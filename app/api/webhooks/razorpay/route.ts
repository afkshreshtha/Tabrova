import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import crypto from "crypto";

const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
if (!webhookSecret) throw new Error("Missing RAZORPAY_WEBHOOK_SECRET");

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
);

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const iso = (ts?: number | null) =>
  ts && ts > 0 ? new Date(ts * 1000).toISOString() : null;

function must(error: { code?: string; message?: string } | null, label: string) {
  if (error) throw new Error(`${label}: ${error.code ?? ""} ${error.message ?? ""}`);
}

function formatMethod(p: any): string | null {
  const m = p?.method ?? null;
  if (m === "upi" && p?.vpa) return `upi (${p.vpa})`;
  if (m === "wallet" && p?.wallet) return `wallet (${p.wallet})`;
  if (m === "netbanking" && p?.bank) return `netbanking (${p.bank})`;
  return m;
}

export async function POST(request: Request) {
  const body = await request.text();
  const signature = request.headers.get("x-razorpay-signature");

  const expected = crypto.createHmac("sha256", webhookSecret!).update(body).digest("hex");
  if (!signature || !safeCompare(expected, signature)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  try {
    const event = JSON.parse(body);
    const subEntity = event.payload?.subscription?.entity;
    const payEntity = event.payload?.payment?.entity;

    switch (event.event) {
      case "subscription.activated":
        await activate(subEntity);
        break;
      case "subscription.charged":
        await recordPayment(subEntity, payEntity);
        await activate(subEntity);
        break;
      case "subscription.pending":
        await setStatusIfActive(subEntity.id, "past_due");
        break;
      case "subscription.halted":
        await setStatus(subEntity.id, "halted"); // make sure your status column allows this
        break;
      case "subscription.cancelled":
        await cancel(subEntity);
        break;
      case "subscription.paused":
        await setStatus(subEntity.id, "paused");
        break;
      case "subscription.resumed":
        await setStatus(subEntity.id, "active");
        break;
      case "subscription.completed":
        await complete(subEntity);
        break;
      case "payment.failed":
        await paymentFailed(payEntity);
        break;
      default:
        break; // acknowledge everything else
    }
    return NextResponse.json({ received: true });
  } catch (err) {
    console.error("Webhook handler failed:", err);
    return NextResponse.json({ error: "Handler failed" }, { status: 500 }); // Razorpay retries
  }
}

async function findSub(rzpSubId: string) {
  const { data, error } = await supabase
    .from("restaurant_subscriptions")
    .select("*")
    .eq("razorpay_subscription_id", rzpSubId)
    .maybeSingle();
  must(error, "findSub");
  return data;
}

async function activate(rzp: any) {
  const sub = await findSub(rzp.id);
  if (!sub) return console.warn("Unknown subscription (stale or replaced):", rzp.id);

  // Plan and cycle come from Razorpay's plan_id, not from hardcoded values
  const { data: plan, error: planErr } = await supabase
    .from("subscription_plans")
    .select("id, razorpay_plan_id_monthly, razorpay_plan_id_yearly")
    .or(`razorpay_plan_id_monthly.eq.${rzp.plan_id},razorpay_plan_id_yearly.eq.${rzp.plan_id}`)
    .maybeSingle();
  must(planErr, "plan lookup");
  if (!plan) throw new Error(`No plan matches Razorpay plan ${rzp.plan_id}`);

  const cycle = plan.razorpay_plan_id_yearly === rzp.plan_id ? "yearly" : "monthly";

  const { error } = await supabase
    .from("restaurant_subscriptions")
    .update({
      plan_id: plan.id,
      billing_cycle: cycle,
      pending_plan_id: null,
      pending_billing_cycle: null,
      status: "active",
      current_period_start: iso(rzp.current_start) ?? sub.current_period_start,
      current_period_end: iso(rzp.current_end) ?? sub.current_period_end,
      trial_start: null,
      trial_end: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", sub.id);
  must(error, "activate update");
}

async function recordPayment(rzp: any, payment: any) {
  if (!payment) return;
  const sub = await findSub(rzp.id);
  if (!sub) return;

  const { error } = await supabase.from("payment_history").insert({
    restaurant_id: sub.restaurant_id,
    subscription_id: sub.id,
    razorpay_payment_id: payment.id,
    razorpay_order_id: payment.order_id ?? null,
    amount: payment.amount,
    currency: payment.currency,
    status: "success",
    payment_method: formatMethod(payment),
    description: `Subscription payment - ${rzp.id}`,
  });
  if (error && error.code !== "23505") must(error, "payment insert"); // 23505 = already recorded
}

async function setStatus(rzpSubId: string, status: string) {
  const { error } = await supabase
    .from("restaurant_subscriptions")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("razorpay_subscription_id", rzpSubId);
  must(error, `set status ${status}`);
}

async function setStatusIfActive(rzpSubId: string, status: string) {
  const { error } = await supabase
    .from("restaurant_subscriptions")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("razorpay_subscription_id", rzpSubId)
    .eq("status", "active");
  must(error, `set status ${status}`);
}

async function cancel(rzp: any) {
  const sub = await findSub(rzp.id);
  if (!sub || sub.status === "created") return; // an unpaid checkout that was replaced
  const { error } = await supabase
    .from("restaurant_subscriptions")
    .update({
      status: "cancelled",
      cancelled_at: new Date().toISOString(),
      cancel_at_period_end: true,
      updated_at: new Date().toISOString(),
    })
    .eq("id", sub.id);
  must(error, "cancel");
}

async function complete(rzp: any) {
  const sub = await findSub(rzp.id);
  if (!sub) return;

  const { data: freePlan, error: planErr } = await supabase
    .from("subscription_plans").select("id").eq("name", "free").single();
  must(planErr, "free plan lookup");

  const { error } = await supabase
    .from("restaurant_subscriptions")
    .update({
      plan_id: freePlan!.id,
      status: "free",
      razorpay_subscription_id: null,
      billing_cycle: null,
      current_period_start: null,
      current_period_end: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", sub.id);
  must(error, "complete update");

  const { error: rpcErr } = await supabase.rpc("handle_plan_downgrade", {
    rest_id: sub.restaurant_id,
    new_plan_id: freePlan!.id,
  });
  must(rpcErr, "downgrade rpc");
}

async function paymentFailed(payment: any) {
  if (!payment?.subscription_id) return; // checkout failures: nothing to do
  const sub = await findSub(payment.subscription_id);
  if (!sub) return;

  const { error } = await supabase.from("payment_history").insert({
    restaurant_id: sub.restaurant_id,
    subscription_id: sub.id,
    razorpay_payment_id: payment.id,
    amount: payment.amount,
    currency: payment.currency,
    status: "failed",
    payment_method: formatMethod(payment),
    description: `Payment failed - ${payment.error_description ?? "Unknown error"}`,
  });
  if (error && error.code !== "23505") must(error, "failed payment insert");

  await setStatusIfActive(payment.subscription_id, "past_due"); // never touches unpaid checkouts
}