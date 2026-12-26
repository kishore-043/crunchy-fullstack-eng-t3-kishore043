import { z } from "zod";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const orderValidation = {
  create: {
    // .strict() rejects client-supplied amount, total, price, status, or currency tampering!
    body: z
      .object({
        customerEmail: z
          .string({ required_error: "customerEmail is required" })
          .trim()
          .toLowerCase()
          .email("Must be a valid email address"),
        items: z
          .array(
            z
              .object({
                productId: z.string().min(1, "productId is required"),
                quantity: z.number().int().min(1).max(20),
              })
              .strict("Unexpected fields in order item are not allowed")
          )
          .min(1, "Order must contain at least one item"),
      })
      .strict("Client-supplied amount, price, or status fields are forbidden"),
  },

  orderIdParam: {
    params: z.object({
      id: z.string().regex(objectIdRegex, "Invalid order ID"),
    }),
  },

  refund: {
    params: z.object({
      id: z.string().regex(objectIdRegex, "Invalid order ID"),
    }),
    body: z
      .object({
        reason: z
          .enum(["requested_by_customer", "duplicate", "fraudulent"])
          .default("requested_by_customer"),
      })
      .strict()
      .optional(),
  },
};
