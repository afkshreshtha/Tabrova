import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import crypto from "crypto";
import Razorpay from "razorpay";

if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
  throw new Error("Missing RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET");
}

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);

const razorpayKeyId = process.env.RAZORPAY_KEY_ID.trim();
const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET.trim();

const razorpay = new Razorpay({
  key_id: razorpayKeyId,
  key_secret: razorpayKeySecret,
});

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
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

    // ── 2. Validate request payload ────────────────────────────────────────
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const {
      razorpay_payment_id,
      razorpay_subscription_id,
      razorpay_signature,
    } = body;

    if (
      typeof razorpay_payment_id !== "string" ||
      typeof razorpay_subscription_id !== "string" ||
      typeof razorpay_signature !== "string" ||
      !razorpay_payment_id ||
      !razorpay_subscription_id ||
      !razorpay_signature
    ) {
      return NextResponse.json(
        { error: "Missing required fields" },
        { status: 400 },
      );
    }

    // ── 3. Find subscription in Supabase & verify user ownership ───────────
    const { data: sub, error: subError } = await supabaseAdmin
      .from("restaurant_subscriptions")
      .select("*")
      .eq("razorpay_subscription_id", razorpay_subscription_id)
      .single();

    if (subError || !sub) {
      return NextResponse.json(
        { error: "Subscription not found" },
        { status: 404 },
      );
    }

    const { data: restaurant } = await supabaseAdmin
      .from("restaurants")
      .select("*")
      .eq("id", sub.restaurant_id)
      .single();

    const restaurantRecord = restaurant as Record<string, unknown> | null;
    const ownerId = restaurantRecord?.owner_id ?? restaurantRecord?.user_id;

    if (!restaurant || !ownerId || ownerId !== user.id) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // ── 4. Resolve expected plan from pending_plan_id (fail closed) ────────
    const expectedPlanId = sub.pending_plan_id ?? sub.plan_id;
    const effectiveBillingCycle =
      sub.pending_billing_cycle ?? sub.billing_cycle;

    if (
      !expectedPlanId ||
      (effectiveBillingCycle !== "monthly" && effectiveBillingCycle !== "yearly")
    ) {
      return NextResponse.json(
        { error: "Subscription plan state invalid" },
        { status: 500 },
      );
    }

    const { data: targetPlan } = await supabaseAdmin
      .from("subscription_plans")
      .select(
        "id, price_monthly, price_yearly, razorpay_plan_id_monthly, razorpay_plan_id_yearly",
      )
      .eq("id", expectedPlanId)
      .eq("is_active", true)
      .single();

    if (!targetPlan) {
      return NextResponse.json(
        { error: "Subscription plan not found" },
        { status: 500 },
      );
    }

    const expectedAmount =
      effectiveBillingCycle === "yearly"
        ? targetPlan.price_yearly
        : targetPlan.price_monthly;

    const expectedRzpPlanId =
      effectiveBillingCycle === "yearly"
        ? targetPlan.razorpay_plan_id_yearly
        : targetPlan.razorpay_plan_id_monthly;

    if (!expectedRzpPlanId) {
      return NextResponse.json(
        { error: "Plan misconfigured" },
        { status: 500 },
      );
    }

    // ── 5. Fetch payment & subscription from Razorpay (400 on bad IDs) ─────
    let payment: any;
    let rzpSub: any;
    try {
      [payment, rzpSub] = await Promise.all([
        razorpay.payments.fetch(razorpay_payment_id),
        razorpay.subscriptions.fetch(razorpay_subscription_id),
      ]);
    } catch {
      return NextResponse.json(
        { error: "Invalid payment or subscription ID" },
        { status: 400 },
      );
    }

    // ── 6. Verify signature or strict invoice-to-subscription link ─────────
    const expectedSubSignature = crypto
      .createHmac("sha256", razorpayKeySecret)
      .update(`${razorpay_payment_id}|${razorpay_subscription_id}`)
      .digest("hex");

    const isSubHmacValid = safeCompare(
      expectedSubSignature,
      razorpay_signature,
    );

    let isLinkedToThisSubscription = false;
    if (!isSubHmacValid && payment?.invoice_id) {
      try {
        const invoice = (await razorpay.invoices.fetch(
          payment.invoice_id,
        )) as any;
        isLinkedToThisSubscription =
          invoice?.subscription_id === razorpay_subscription_id;
      } catch {
        // Non-fatal: invoice lookup failed
      }
    }

    const isPlanValid =
      rzpSub?.id === razorpay_subscription_id &&
      rzpSub?.plan_id === expectedRzpPlanId;

    // Ensure payment was created for this subscription (5-min clock buffer)
    const isFreshPayment =
      Number(payment?.created_at) >= Number(rzpSub?.created_at ?? 0) - 300;

    const isActivePaid =
      rzpSub?.status === "active" &&
      payment?.status === "captured" &&
      payment?.currency === "INR" &&
      Number(payment?.amount) === Number(expectedAmount);

    // Future start_at trial mandate auth (small auth charge auto-refunded by Razorpay)
    const isTrialAuthenticated =
      rzpSub?.status === "authenticated" &&
      payment?.currency === "INR" &&
      ["captured", "authorized", "refunded"].includes(payment?.status);

    const isVerified =
      isPlanValid &&
      isFreshPayment &&
      (isSubHmacValid || isLinkedToThisSubscription) &&
      (isActivePaid || isTrialAuthenticated);

    if (!isVerified) {
      console.error("❌ Payment verification rejected", {
        subId: sub.id,
        isSubHmacValid,
        isLinkedToThisSubscription,
        isPlanValid,
        isFreshPayment,
        paymentStatus: payment?.status,
        paymentAmount: payment?.amount,
        expectedAmount,
        rzpSubStatus: rzpSub?.status,
      });
      return NextResponse.json(
        { error: "Payment verification failed" },
        { status: 400 },
      );
    }

    // ── 7. Record payment idempotently (backed by UNIQUE constraint) ───────
    if (isActivePaid) {
      const method = payment?.method ?? null;
      const paymentMethod =
        method === "upi" && payment?.vpa
          ? `upi (${payment.vpa})`
          : method === "wallet" && payment?.wallet
            ? `wallet (${payment.wallet})`
            : method === "netbanking" && payment?.bank
              ? `netbanking (${payment.bank})`
              : method;

      const { error: paymentError } = await supabaseAdmin
        .from("payment_history")
        .insert({
          restaurant_id: sub.restaurant_id,
          subscription_id: sub.id,
          razorpay_payment_id,
          razorpay_order_id: payment?.order_id ?? null,
          amount: Number(payment.amount),
          currency: payment.currency,
          status: "success",
          payment_method: paymentMethod,
          description: `Subscription payment - ${effectiveBillingCycle} plan`,
        });

      if (paymentError) {
        if (paymentError.code === "23505") {
          const { data: existing } = await supabaseAdmin
            .from("payment_history")
            .select("subscription_id")
            .eq("razorpay_payment_id", razorpay_payment_id)
            .single();

          if (existing?.subscription_id !== sub.id) {
            return NextResponse.json(
              { error: "Payment already used for another subscription" },
              { status: 400 },
            );
          }
        } else {
          console.error("❌ Failed to record payment:", paymentError.code);
          return NextResponse.json(
            { error: "Failed to record payment" },
            { status: 500 },
          );
        }
      }
    }

    // ── 8. Promote pending plan & activate the specific subscription row ───
    const now = new Date();
    const periodStart = rzpSub?.current_start
      ? new Date(rzpSub.current_start * 1000).toISOString()
      : sub.current_period_start || now.toISOString();

    let periodEnd = rzpSub?.current_end
      ? new Date(rzpSub.current_end * 1000).toISOString()
      : sub.current_period_end;

    if (!periodEnd) {
      const endDate = new Date(periodStart);
      if (effectiveBillingCycle === "yearly") {
        endDate.setFullYear(endDate.getFullYear() + 1);
      } else {
        endDate.setMonth(endDate.getMonth() + 1);
      }
      periodEnd = endDate.toISOString();
    }

    const newStatus = isActivePaid ? "active" : "trialing";

    const { error: updateError } = await supabaseAdmin
      .from("restaurant_subscriptions")
      .update({
        plan_id: targetPlan.id,
        billing_cycle: effectiveBillingCycle,
        pending_plan_id: null,
        pending_billing_cycle: null,
        status: newStatus,
        current_period_start: periodStart,
        current_period_end: periodEnd,
        ...(isActivePaid ? { trial_start: null, trial_end: null } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", sub.id);

    if (updateError) {
      console.error("❌ Failed to update subscription:", updateError.code);
      return NextResponse.json(
        { error: "Failed to activate subscription" },
        { status: 500 },
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("❌ Unexpected verification error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}