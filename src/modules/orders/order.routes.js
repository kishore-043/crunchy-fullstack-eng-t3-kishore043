import { Router } from "express";
import { orderController } from "./order.controller.js";
import { orderValidation } from "./order.validation.js";
import { validate } from "../../middleware/validation.js";

const router = Router();

router.get("/products", orderController.listProducts);

router.get("/orders", orderController.listOrders);

router.post(
  "/orders",
  validate({ body: orderValidation.create.body }),
  orderController.createOrder
);

router.get(
  "/orders/:id",
  validate({ params: orderValidation.orderIdParam.params }),
  orderController.getOrder
);

router.post(
  "/orders/:id/checkout",
  validate({ params: orderValidation.orderIdParam.params }),
  orderController.createCheckout
);

router.post(
  "/orders/:id/refund",
  validate({
    params: orderValidation.refund.params,
    body: orderValidation.refund.body,
  }),
  orderController.refundOrder
);

export default router;
