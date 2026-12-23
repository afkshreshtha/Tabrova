import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import Razorpay from "razorpay";
import type { Database } from "@/types/supabase";

if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
  throw new Error("Missing RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET");
}

const razorpayKeyId = process.env.RAZORPAY_KEY_ID.trim();
const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET.trim();

const razorpay = new Razorpay({
  key_id: razorpayKeyId,
  key_secret: razorpayKeySecret,
});

const supabaseAdmin = createClient<Database>(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);

interface RazorpayCustomer {
  id: string;
}

interface RazorpaySubscription {
  id: string;
  status: string;
  start_at: number | null;
  current_start: number | null;
  current_end: number | null;
}

export async function POST(request: Request) {
  try {
    // ── 1. Authenticate calling user ───────────────────────────────────────
    const cookieStore = await cookies();
    const supabaseAuth = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll: () => cookieStore.getAll(),
          setAll: () => {},
        },
      },
    );

    const {
      data: { user },
      error: authError,
    } = await supabaseAuth.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // ── 2. Validate request body ───────────────────────────────────────────
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { planId, billingCycle, restaurantId } = body;

    if (
      typeof planId !== "string" ||
      !planId.trim() ||
      typeof restaurantId !== "string" ||
      !restaurantId.trim() ||
      (billingCycle !== "monthly" && billingCycle !== "yearly")
    ) {
      return NextResponse.json(
        { error: "Invalid plan, billing cycle, or restaurant ID" },
        { status: 400 },
      );
    }

    // ── 3. Fetch restaurant & verify ownership ─────────────────────────────
    const { data: restaurant, error: restaurantError } = await supabaseAdmin
      .from("restaurants")
      .select("*")
      .eq("id", restaurantId)
      .single();

    if (restaurantError || !restaurant) {
      return NextResponse.json(
        { error: "Restaurant not found" },
        { status: 404 },
      );
    }

    const restaurantRecord = restaurant as Record<string, unknown>;
    const ownerId = restaurantRecord.owner_id ?? restaurantRecord.user_id;
    const billingEmail = String(restaurant.email ?? "").trim();
    const billingPhone = String(restaurant.phone ?? "")
      .replace(/\s+/g, "")
      .trim();

    if (!ownerId || ownerId !== user.id) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    if (!billingEmail || !billingPhone) {
      return NextResponse.json(
        {
          error:
            "Restaurant email and phone number are required before subscribing",
        },
        { status: 400 },
      );
    }

    // ── 4. Fetch active, purchasable plan ──────────────────────────────────
    const { data: plan, error: planError } = await supabaseAdmin
      .from("subscription_plans")
      .select("*")
      .eq("id", planId)
      .eq("is_active", true)
      .single();

    if (planError || !plan) {
      return NextResponse.json(
        { error: "Selected plan is unavailable" },
        { status: 404 },
      );
    }

    const razorpayPlanId =
      billingCycle === "yearly"
        ? plan.razorpay_plan_id_yearly
        : plan.razorpay_plan_id_monthly;

    const amount =
      billingCycle === "yearly" ? plan.price_yearly : plan.price_monthly;

    if (!razorpayPlanId || !amount || Number(amount) <= 0) {
      return NextResponse.json(
        { error: "Plan is not configured for billing" },
        { status: 400 },
      );
    }

    // ── 5. Inspect existing subscription state ─────────────────────────────
    const { data: existingSubData } = await supabaseAdmin
      .from("restaurant_subscriptions")
      .select("*")
      .eq("restaurant_id", restaurantId)
      .maybeSingle();

    const existingSub = existingSubData as
      | (typeof existingSubData & {
          pending_plan_id?: string | null;
          pending_billing_cycle?: string | null;
        })
      | null;

    if (existingSub?.status === "active") {
      return NextResponse.json(
        { error: "Restaurant already has an active subscription" },
        { status: 409 },
      );
    }

    // Reuse an unpaid "created" subscription if retrying the same plan & cycle
    if (
      existingSub?.status === "created" &&
      existingSub.razorpay_subscription_id &&
      existingSub.pending_plan_id === plan.id &&
      existingSub.pending_billing_cycle === billingCycle
    ) {
      try {
        const existingRzpSub = (await razorpay.subscriptions.fetch(
          existingSub.razorpay_subscription_id,
        )) as unknown as RazorpaySubscription;

        if (existingRzpSub.status === "created") {
          return NextResponse.json({
            keyId: razorpayKeyId,
            subscriptionId: existingRzpSub.id,
            amount,
            currency: "INR",
            name: restaurant.name,
            email: restaurant.email,
            planName: plan.display_name,
            billingCycle,
          });
        }
      } catch {
        // Fall through and create a fresh subscription if fetch fails
      }
    }

    // Cancel any stale unpaid "created" Razorpay subscription before replacing it
    if (
      existingSub?.status === "created" &&
      existingSub.razorpay_subscription_id
    ) {
      try {
        await razorpay.subscriptions.cancel(
          existingSub.razorpay_subscription_id,
        );
      } catch {
        // Non-fatal if already expired or cancelled on Razorpay
      }
    }

    // ── 6. Resolve or create isolated Razorpay customer ────────────────────
    let customerId = existingSub?.razorpay_customer_id ?? null;

    if (!customerId) {
      const customer = (await razorpay.customers.create({
        name: restaurant.name,
        email: billingEmail,
        contact: billingPhone,
        fail_existing: 0,
        notes: {
          restaurant_id: restaurantId,
        },
      } as Parameters<
        typeof razorpay.customers.create
      >[0])) as RazorpayCustomer;

      const { data: conflictingSub } = await supabaseAdmin
        .from("restaurant_subscriptions")
        .select("restaurant_id")
        .eq("razorpay_customer_id", customer.id)
        .neq("restaurant_id", restaurantId)
        .maybeSingle();

      if (conflictingSub) {
        return NextResponse.json(
          {
            error:
              "Billing email or phone is already linked to another restaurant",
          },
          { status: 409 },
        );
      }

      customerId = customer.id;
    }

    // ── 7. Create subscription in Razorpay ─────────────────────────────────
    const subscription = (await razorpay.subscriptions.create({
      plan_id: razorpayPlanId,
      customer_id: customerId,
      total_count: billingCycle === "yearly" ? 10 : 12,
      quantity: 1,
      customer_notify: 1,
      notes: {
        restaurant_id: restaurantId,
        plan_id: plan.id,
        billing_cycle: billingCycle,
      },
    } as unknown as Parameters<
      typeof razorpay.subscriptions.create
    >[0])) as unknown as RazorpaySubscription;

    // ── 8. Persist pending plan (rollback Razorpay sub if DB write fails) ──
    const now = new Date();
    const periodStart =
      subscription.start_at && subscription.start_at > 0
        ? new Date(subscription.start_at * 1000)
        : subscription.current_start && subscription.current_start > 0
          ? new Date(subscription.current_start * 1000)
          : now;

    let periodEnd: Date;
    if (subscription.current_end && subscription.current_end > 0) {
      periodEnd = new Date(subscription.current_end * 1000);
    } else {
      periodEnd = new Date(periodStart);
      if (billingCycle === "yearly") {
        periodEnd.setFullYear(periodEnd.getFullYear() + 1);
      } else {
        periodEnd.setMonth(periodEnd.getMonth() + 1);
      }
    }

    const preservedStatus =
      existingSub?.status === "trialing" ? "trialing" : "created";

    const updatePayload = {
      razorpay_subscription_id: subscription.id,
      razorpay_customer_id: customerId,
      pending_plan_id: plan.id,
      pending_billing_cycle: billingCycle,
      status: preservedStatus,
      current_period_start: periodStart.toISOString(),
      current_period_end: periodEnd.toISOString(),
      trial_start: existingSub?.trial_start ?? null,
      trial_end: existingSub?.trial_end ?? null,
      updated_at: now.toISOString(),
    };

    const { error: dbError } = existingSub
      ? await supabaseAdmin
          .from("restaurant_subscriptions")
          .update(updatePayload as never)
          .eq("id", existingSub.id)
      : await supabaseAdmin.from("restaurant_subscriptions").insert({
          restaurant_id: restaurantId,
          plan_id: plan.id,
          billing_cycle: billingCycle,
          ...updatePayload,
        } as never);

    if (dbError) {
      console.error("❌ Failed to save subscription to DB:", dbError.code);
      try {
        await razorpay.subscriptions.cancel(subscription.id);
      } catch (cancelErr) {
        console.error(
          "❌ Failed to cancel orphaned Razorpay subscription:",
          subscription.id,
          cancelErr,
        );
      }
      return NextResponse.json(
        { error: "Failed to initialize subscription" },
        { status: 500 },
      );
    }

    return NextResponse.json({
      keyId: razorpayKeyId,
      subscriptionId: subscription.id,
      amount,
      currency: "INR",
      name: restaurant.name,
      email: restaurant.email,
      planName: plan.display_name,
      billingCycle,
    });
  } catch (err) {
    console.error("❌ Subscription creation error:", err);
    return NextResponse.json(
      { error: "Failed to create subscription" },
      { status: 500 },
    );
  }
}
