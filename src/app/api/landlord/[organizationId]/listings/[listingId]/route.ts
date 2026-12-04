import { RentalListingStatus } from "@prisma/client";
import {
  authorizationErrorResponse,
  requireOrganizationAccess,
} from "@/lib/auth/authorization";
import { isSameOriginRequest, parseJsonRequest } from "@/lib/http";
import { getPrisma } from "@/lib/prisma";
import {
  landlordListingStatusSchema,
  rentalListingInputSchema,
} from "@/lib/rental-validation";

const landlordListingUpdateSchema = rentalListingInputSchema
  .partial()
  .extend({ status: landlordListingStatusSchema.shape.status.optional() });

export async function PATCH(
  request: Request,
  {
    params,
  }: { params: Promise<{ organizationId: string; listingId: string }> },
) {
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "Invalid request origin." }, { status: 403 });
  }

  try {
    const { organizationId, listingId } = await params;
    await requireOrganizationAccess(organizationId, "OPERATOR");
    const body = await parseJsonRequest(request);
    if ("response" in body) return body.response;
    const parsed = landlordListingUpdateSchema.safeParse(body.data);
    if (!parsed.success || Object.keys(parsed.data ?? {}).length === 0) {
      return Response.json(
        { error: "Check the rental details and try again." },
        { status: 400 },
      );
    }

    const prisma = getPrisma();
    const { status, ...listingData } = parsed.data;

    const outcome = await prisma.$transaction(async (transaction) => {
      const listing = await transaction.rentalListing.findFirst({
        where: { id: listingId, organizationId },
        select: { id: true, status: true },
      });
      if (!listing) return "missing" as const;
      if (listing.status === RentalListingStatus.REJECTED) {
        return "rejected" as const;
      }

      const needsReview =
        listing.status === RentalListingStatus.PUBLISHED &&
        Object.keys(listingData).length > 0;

      // Optimistic lock: only update if the status is unchanged since the read,
      // so a concurrent moderation action cannot be silently overwritten.
      const updated = await transaction.rentalListing.updateMany({
        where: { id: listingId, organizationId, status: listing.status },
        data: {
          ...listingData,
          ...(status ? { status } : {}),
          ...(needsReview
            ? { status: RentalListingStatus.PENDING_REVIEW }
            : {}),
          ...(needsReview ? { publishedAt: null } : {}),
        },
      });

      if (updated.count !== 1) return "conflict" as const;
      return "ok" as const;
    });

    if (outcome === "missing") {
      return Response.json({ error: "Rental not found." }, { status: 404 });
    }
    if (outcome === "rejected") {
      return Response.json(
        { error: "Rejected rentals must be reviewed by a platform admin." },
        { status: 409 },
      );
    }
    if (outcome === "conflict") {
      return Response.json(
        {
          error:
            "This rental changed while you were editing. Reload and try again.",
        },
        { status: 409 },
      );
    }
    return Response.json({ updated: true });
  } catch (error) {
    return authorizationErrorResponse(error);
  }
}
