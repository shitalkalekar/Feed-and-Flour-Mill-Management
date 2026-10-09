import { audit } from "@/lib/audit";
import { verifyCsrf } from "@/lib/csrf";
import { AppError } from "@/lib/errors";
import { handle, ok, readBody } from "@/lib/http";
import { checkRate, RATE_LIMITS } from "@/lib/rate-limit";
import { clientIp } from "@/lib/request-context";
import { createPaymentClaimSchema } from "@/lib/validation";
import { requireSession } from "@/services/authService";
import {
  createPaymentClaim,
  listPaymentClaimsForCustomer,
} from "@/services/paymentClaimService";
import type { Types } from "mongoose";

export const dynamic = "force-dynamic";

/** Customer: report a payment done via QR / UPI with UTR / receipt */
export async function POST(request: Request) {
  return handle(async () => {
    await verifyCsrf(request);
    const ip = clientIp(request);
    const rate = checkRate(
      `customer-mutation:${ip}`,
      RATE_LIMITS.generalMutation.limit,
      RATE_LIMITS.generalMutation.windowMs,
    );
    if (!rate.ok) {
      return Response.json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "Too many requests, try later",
            retryAfter: rate.retryAfterSeconds,
          },
        },
        { status: 429 },
      );
    }

    const customerId = (await requireSession("customer")) as Types.ObjectId;
    
    // Max 5 claims per hour per customer
    const claimRate = checkRate(`claim:${customerId.toString()}`, 5, 3600 * 1000);
    if (!claimRate.ok) {
      return Response.json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "Maximum 5 claim submissions allowed per hour",
            retryAfter: claimRate.retryAfterSeconds,
          },
        },
        { status: 429 },
      );
    }

    const body = await readBody(request);
    const parsed = createPaymentClaimSchema.safeParse(body);
    if (!parsed.success) {
      const fieldErrors = parsed.error.flatten().fieldErrors;
      const firstField = Object.keys(fieldErrors)[0];
      const firstMessage = firstField ? fieldErrors[firstField as keyof typeof fieldErrors]?.[0] : "Invalid payment report data";
      return Response.json(
        {
          error: {
            code: "VALIDATION",
            message: firstMessage || "Invalid payment report data",
            fields: fieldErrors,
          },
        },
        { status: 400 }
      );
    }

    const claim = await createPaymentClaim({
      customerId,
      orderId: parsed.data.orderId,
      amount: parsed.data.amount,
      upiTxnId: parsed.data.upiTxnId,
      paymentDate: parsed.data.paymentDate,
      receiptImage: parsed.data.receiptImage,
      notes: parsed.data.notes,
    });

    audit({
      action: "payment.claim.create",
      actor: { actorId: customerId.toString(), actorKind: "customer" },
      meta: {
        claimId: claim.id,
        orderId: claim.orderId,
        orderNumber: claim.orderNumber,
        amount: claim.amount,
        upiTxnId: claim.upiTxnId,
        hasReceipt: !!claim.receiptImage,
      },
      ip,
      userAgent: request.headers.get("user-agent") ?? undefined,
    });

    return ok({ claim });
  });
}

/** Customer: view own submitted payment claims */
export async function GET() {
  return handle(async () => {
    const customerId = (await requireSession("customer")) as Types.ObjectId;
    const claims = await listPaymentClaimsForCustomer(customerId);
    return ok({ claims });
  });
}
