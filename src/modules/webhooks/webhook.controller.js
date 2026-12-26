import { webhookService } from "./webhook.service.js";

export const webhookController = {
  async handleStripe(req, res, next) {
    try {
      const signature = req.headers["stripe-signature"];
      const result = await webhookService.processStripeWebhook(req.body, signature);

      res.status(200).json({
        success: true,
        ...result,
      });
    } catch (err) {
      next(err);
    }
  },
};
