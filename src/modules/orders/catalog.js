import { AppError } from "../../utils/AppError.js";

/**
 * Authoritative server-side product catalog.
 * All prices are stored in smallest currency unit (USD cents).
 * Client-submitted prices/totals are NEVER trusted.
 */
export const PRODUCT_CATALOG = Object.freeze({
  "prod_pro_course": {
    id: "prod_pro_course",
    name: "Full-Stack Engineering Mastery Pass",
    description: "Complete access to backend, auth, and distributed payments modules",
    unitAmount: 4900, // $49.00
    currency: "usd",
  },
  "prod_security_audit": {
    id: "prod_security_audit",
    name: "Production Security Review Kit",
    description: "Automated audit checklists, threat models, and replay harnesses",
    unitAmount: 2900, // $29.00
    currency: "usd",
  },
  "prod_cloud_credits": {
    id: "prod_cloud_credits",
    name: "Sandbox Infrastructure Pack",
    description: "Test-mode compute and webhook tunnel credits",
    unitAmount: 1500, // $15.00
    currency: "usd",
  },
});

export function listCatalogProducts() {
  return Object.values(PRODUCT_CATALOG);
}

/**
 * Computes authoritative line items and total amount strictly from server-side catalog.
 */
export function calculateOrderPricing(requestedItems) {
  let totalAmount = 0;
  const lineItems = [];

  for (const item of requestedItems) {
    const product = PRODUCT_CATALOG[item.productId];
    if (!product) {
      throw new AppError(
        `Unknown productId: '${item.productId}'`,
        400,
        "INVALID_PRODUCT"
      );
    }

    const subtotal = product.unitAmount * item.quantity;
    totalAmount += subtotal;

    lineItems.push({
      productId: product.id,
      name: product.name,
      unitAmount: product.unitAmount,
      quantity: item.quantity,
      subtotal,
    });
  }

  return {
    currency: "usd",
    totalAmount,
    items: lineItems,
  };
}
