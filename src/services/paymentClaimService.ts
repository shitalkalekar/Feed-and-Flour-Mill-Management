import "server-only";

import { Types } from "mongoose";
import { connectDb } from "@/lib/db";
import { AppError, badRequestError, notFoundError } from "@/lib/errors";
import { CustomerModel } from "@/models/Customer";
import { OrderModel } from "@/models/Order";
import { NotificationModel } from "@/models/Notification";
import { PaymentClaimModel, type PaymentClaim, type PaymentClaimStatus } from "@/models/PaymentClaim";
import { requireSession } from "@/services/authService";
import { recordPayment } from "@/services/orderService";

export interface PaymentClaimView {
  id: string;
  customerId: string;
  customerName?: string;
  customerMobile?: string;
  orderId?: string | null;
  orderNumber?: number | null;
  amount: number;
  upiTxnId: string;
  receiptImage?: string | null;
  notes?: string;
  status: PaymentClaimStatus;
  rejectionReason?: string;
  createdAt: string;
  reviewedAt?: string | null;
}

function toClaimView(
  doc: PaymentClaim & { _id: Types.ObjectId },
  customer?: { name: string; mobile: string } | null,
): PaymentClaimView {
  return {
    id: String(doc._id),
    customerId: String(doc.customerId),
    customerName: customer?.name,
    customerMobile: customer?.mobile,
    orderId: doc.orderId ? String(doc.orderId) : null,
    orderNumber: doc.orderNumber,
    amount: doc.amount,
    upiTxnId: doc.upiTxnId,
    receiptImage: doc.receiptImage,
    notes: doc.notes,
    status: doc.status,
    rejectionReason: doc.rejectionReason,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : String(doc.createdAt),
    reviewedAt: doc.reviewedAt instanceof Date ? doc.reviewedAt.toISOString() : doc.reviewedAt ? String(doc.reviewedAt) : null,
  };
}

import { createHash } from "crypto";
import { cloudinary } from "@/lib/cloudinary";

export interface CreatePaymentClaimInput {
  customerId: Types.ObjectId;
  orderId?: string | null;
  amount: number;
  upiTxnId: string;
  paymentDate?: string;
  receiptImage?: string;
  notes?: string;
}

export async function createPaymentClaim(input: CreatePaymentClaimInput): Promise<PaymentClaimView> {
  await connectDb();

  const customer = await CustomerModel.findById(input.customerId).select("name mobile lang active");
  if (!customer) throw notFoundError("Customer not found");
  if (!customer.active) throw new AppError(403, "Account is inactive", "ACCOUNT_INACTIVE");

  const upiTrimmed = input.upiTxnId.trim();
  if (/^(\d)\1{11}$/.test(upiTrimmed) || /^(.+?)\1+$/.test(upiTrimmed) || "01234567890123456789".includes(upiTrimmed) || "98765432109876543210".includes(upiTrimmed)) {
    throw badRequestError("Invalid transaction ID sequence.");
  }

  let orderDocId: Types.ObjectId | null = null;
  let orderNumber: number | null = null;

  if (input.orderId) {
    const order = await OrderModel.findOne({
      _id: new Types.ObjectId(input.orderId),
      customerId: input.customerId,
    }).select("orderId outstanding totalCharges paidAmount createdAt");
    if (!order) throw notFoundError("Order not found or does not belong to you");

    orderDocId = order._id as Types.ObjectId;
    orderNumber = order.orderId;

    const remainingDue = order.totalCharges - order.paidAmount;
    
    // Sum existing pending claims for this order
    const existingPending = await PaymentClaimModel.aggregate([
      { $match: { orderId: order._id, status: "pending" } },
      { $group: { _id: null, totalPending: { $sum: "$amount" }, count: { $sum: 1 } } }
    ]);
    const totalPending = existingPending[0]?.totalPending || 0;
    const pendingCount = existingPending[0]?.count || 0;

    if (pendingCount >= 3) {
      throw badRequestError("Maximum of 3 pending claims allowed per order.");
    }
    if (input.amount > remainingDue - totalPending) {
      throw badRequestError(`Amount cannot exceed the remaining balance of ₹${remainingDue - totalPending}.`);
    }

    if (input.paymentDate && new Date(input.paymentDate) < order.createdAt) {
      throw badRequestError("Payment date cannot be before order creation date.");
    }
  }

  if (input.paymentDate) {
    const d = new Date(input.paymentDate);
    const now = new Date();
    if (d > new Date(now.getTime() + 5 * 60 * 1000)) {
      throw badRequestError("Payment date cannot be in the future.");
    }
  }

  let receiptHash: string | undefined = undefined;

  if (input.receiptImage) {
    // Handle receipt image (assumed base64 data URI)
    const match = input.receiptImage.match(/^data:image\/(jpeg|png|webp);base64,(.+)$/);
    if (!match) {
      throw badRequestError("Invalid base64 string format.");
    }

    const base64Data = match[2];
    const buffer = Buffer.from(base64Data, "base64");

    if (buffer.length > 5 * 1024 * 1024) {
      throw badRequestError("Receipt image is too large (max 5 MB).");
    }

    // Magic bytes check
    const magic = buffer.toString("hex", 0, 8); // 16 hex chars
    if (!magic.startsWith("ffd8ff") && !magic.startsWith("89504e470d0a1a0a")) {
      const riff = buffer.toString("hex", 0, 4);
      const webp = buffer.toString("hex", 8, 12);
      if (!(riff === "52494646" && webp === "57454250")) {
        throw badRequestError("Invalid file type (magic bytes check failed).");
      }
    }

    receiptHash = createHash("sha256").update(buffer).digest("hex");
  }

  const orConditions: any[] = [{ upiTxnId: upiTrimmed }];
  if (receiptHash) {
    orConditions.push({ receiptHash });
  }

  const existing = await PaymentClaimModel.findOne({
    $or: orConditions,
    status: { $in: ["pending", "approved"] }
  });
  
  if (existing) {
    if (existing.upiTxnId === upiTrimmed) throw badRequestError("This transaction ID has already been used.");
    throw badRequestError("This receipt has already been submitted.");
  }

  let receiptUrl: string | null = null;
  let receiptPublicId: string | undefined = undefined;

  if (input.receiptImage) {
    try {
      const uploadResult = await cloudinary.uploader.upload(input.receiptImage, {
        folder: "feedmill/receipts",
        resource_type: "image",
        overwrite: false,
      });
      receiptUrl = uploadResult.secure_url;
      receiptPublicId = uploadResult.public_id;
    } catch (err) {
      throw badRequestError("Failed to upload receipt image.");
    }
  }

  try {
    const claim = await PaymentClaimModel.create({
      customerId: input.customerId,
      orderId: orderDocId,
      orderNumber,
      amount: Math.round(input.amount * 100) / 100,
      upiTxnId: upiTrimmed,
      receiptImage: receiptUrl,
      receiptPublicId,
      receiptHash,
      paymentDate: input.paymentDate ? new Date(input.paymentDate) : new Date(),
      notes: input.notes?.trim() || "",
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Inbox receipt note for customer
    const lang = customer.lang ?? "mr";
    const noteMessage =
      lang === "mr"
        ? `तुमचे ₹${claim.amount} चे पेमेंट (UTR: ${claim.upiTxnId}) नोंदीसाठी पाठवले आहे. गिरणीकडून पडताळणी प्रलंबित आहे.`
        : `Your payment of ₹${claim.amount} (UTR: ${claim.upiTxnId}) has been submitted. Pending mill verification.`;

    await NotificationModel.create({
      customerId: input.customerId,
      type: "paymentDue",
      message: noteMessage,
      lang,
      channels: ["inApp"],
      sentAt: new Date(),
      readAt: null,
      createdAt: new Date(),
    });

    return toClaimView(claim.toObject() as unknown as PaymentClaim & { _id: Types.ObjectId }, {
      name: customer.name,
      mobile: customer.mobile,
    });
  } catch (error: unknown) {
    // Delete the saved file if DB insertion fails
    if (receiptPublicId) {
      cloudinary.uploader.destroy(receiptPublicId).catch(() => {});
    }
    
    if (error instanceof Error && (error as any).code === 11000) {
      if ((error as any).keyPattern?.upiTxnId) {
        throw badRequestError("This transaction ID has already been used.");
      }
      if ((error as any).keyPattern?.receiptHash) {
        throw badRequestError("This receipt has already been submitted.");
      }
    }
    throw error;
  }
}

/** Owner-only: List pending claims awaiting approval */
export async function listPendingPaymentClaims(): Promise<PaymentClaimView[]> {
  await requireSession("owner");
  await connectDb();

  const claims = await PaymentClaimModel.find({ status: "pending" })
    .sort({ createdAt: -1 })
    .populate<{ customerId: { name: string; mobile: string; _id: Types.ObjectId } }>(
      "customerId",
      "name mobile",
    )
    .lean();

  return claims.map((c) => {
    const cust = typeof c.customerId === "object" && c.customerId !== null ? c.customerId : null;
    return toClaimView(c as unknown as PaymentClaim & { _id: Types.ObjectId }, cust);
  });
}

/** Customer-scoped: List payment claims for a specific customer */
export async function listPaymentClaimsForCustomer(
  customerId: Types.ObjectId,
): Promise<PaymentClaimView[]> {
  await connectDb();

  const claims = await PaymentClaimModel.find({ customerId })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();

  return claims.map((c) => toClaimView(c as unknown as PaymentClaim & { _id: Types.ObjectId }));
}

/** Owner-only: Approve a payment claim and automatically record the payment onto the order */
export async function approvePaymentClaim(
  claimId: string,
  adminId: string,
): Promise<PaymentClaimView> {
  await requireSession("owner");
  await connectDb();

  const claim = await PaymentClaimModel.findById(claimId);
  if (!claim) throw notFoundError("Payment claim not found");
  if (claim.status !== "pending") throw badRequestError("Claim has already been processed");

  // If claim is tied to an order, re-validate remaining due before applying
  if (claim.orderId) {
    const order = await OrderModel.findById(claim.orderId);
    if (!order) throw notFoundError("Order no longer exists");

    const remainingDue = order.totalCharges - order.paidAmount;
    if (claim.amount > remainingDue) {
      throw badRequestError(`Cannot approve: Claim amount (₹${claim.amount}) exceeds order remaining due (₹${remainingDue}). Reject this claim.`);
    }
  }

  const updatedClaim = await PaymentClaimModel.findOneAndUpdate(
    { _id: claim._id, status: "pending" },
    {
      $set: {
        status: "approved",
        reviewedAt: new Date(),
        reviewedBy: new Types.ObjectId(adminId)
      }
    },
    { new: true }
  );

  if (!updatedClaim) {
    throw badRequestError("Claim has already been processed by another request");
  }

  if (updatedClaim.orderId) {
    try {
      await recordPayment(String(updatedClaim.orderId), {
        amount: Math.round(updatedClaim.amount * 100) / 100,
        method: "upi",
        upiTxnId: updatedClaim.upiTxnId,
      });
    } catch (err) {
      await PaymentClaimModel.updateOne(
        { _id: updatedClaim._id },
        {
          $set: { status: "pending" },
          $unset: { reviewedAt: "", reviewedBy: "" }
        }
      );
      throw err;
    }
  }

  // Send positive confirmation notification to the customer
  const customer = await CustomerModel.findById(updatedClaim.customerId).select("name mobile lang");
  if (customer) {
    const lang = customer.lang ?? "mr";
    const ordStr = updatedClaim.orderNumber ? `(ऑर्डर #${updatedClaim.orderNumber}) ` : "";
    const ordStrEn = updatedClaim.orderNumber ? `(Order #${updatedClaim.orderNumber}) ` : "";
    const msg =
      lang === "mr"
        ? `तुमचे ₹${updatedClaim.amount} चे पेमेंट ${ordStr}स्वीकारले गेले आहे व जमा झाले. धन्यवाद!`
        : `Your payment of ₹${updatedClaim.amount} ${ordStrEn}has been verified and recorded. Thank you!`;

    await NotificationModel.create({
      customerId: updatedClaim.customerId,
      type: "paymentReceived",
      message: msg,
      lang,
      channels: ["inApp"],
      sentAt: new Date(),
      readAt: null,
      createdAt: new Date(),
    });
  }

  return toClaimView(updatedClaim.toObject() as unknown as PaymentClaim & { _id: Types.ObjectId }, customer);
}

/** Owner-only: Reject an invalid or unreceived payment claim */
export async function rejectPaymentClaim(
  claimId: string,
  adminId: string,
  reason: string,
): Promise<PaymentClaimView> {
  await requireSession("owner");
  await connectDb();

  const rejectionReason = reason.trim() || "पेमेंट बँकेत जमा झालेले नाही / Not received in account";

  const updatedClaim = await PaymentClaimModel.findOneAndUpdate(
    { _id: new Types.ObjectId(claimId), status: "pending" },
    {
      $set: {
        status: "rejected",
        rejectionReason,
        reviewedAt: new Date(),
        reviewedBy: new Types.ObjectId(adminId)
      }
    },
    { new: true }
  );

  if (!updatedClaim) {
    const existing = await PaymentClaimModel.findById(claimId);
    if (!existing) throw notFoundError("Payment claim not found");
    throw badRequestError("Claim has already been processed by another request");
  }

  // Send rejection notice to customer
  const customer = await CustomerModel.findById(updatedClaim.customerId).select("lang");
  if (customer) {
    const lang = customer.lang ?? "mr";
    const ordStr = updatedClaim.orderNumber ? `(ऑर्डर #${updatedClaim.orderNumber}) ` : "";
    const ordStrEn = updatedClaim.orderNumber ? `(Order #${updatedClaim.orderNumber}) ` : "";
    const msg =
      lang === "mr"
        ? `तुमचा ₹${updatedClaim.amount} चा पेमेंट दावा ${ordStr}नाकारला गेला: ${updatedClaim.rejectionReason}`
        : `Your payment claim of ₹${updatedClaim.amount} ${ordStrEn}was rejected: ${updatedClaim.rejectionReason}`;

    await NotificationModel.create({
      customerId: updatedClaim.customerId,
      type: "paymentDue",
      message: msg,
      lang,
      channels: ["inApp"],
      sentAt: new Date(),
      readAt: null,
      createdAt: new Date(),
    });
  }

  return toClaimView(updatedClaim.toObject() as unknown as PaymentClaim & { _id: Types.ObjectId });
}
