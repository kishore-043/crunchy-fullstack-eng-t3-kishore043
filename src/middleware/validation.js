import { AppError } from "../utils/AppError.js";

export function validate(schemas = {}) {
  return (req, res, next) => {
    try {
      if (schemas.params) {
        const result = schemas.params.safeParse(req.params);
        if (!result.success) {
          return next(
            new AppError(
              "Invalid request parameters",
              400,
              "VALIDATION_ERROR",
              formatZodErrors(result.error)
            )
          );
        }
        req.params = result.data;
      }

      if (schemas.query) {
        const result = schemas.query.safeParse(req.query);
        if (!result.success) {
          return next(
            new AppError(
              "Invalid request query parameters",
              400,
              "VALIDATION_ERROR",
              formatZodErrors(result.error)
            )
          );
        }
        req.query = result.data;
      }

      if (schemas.body) {
        const result = schemas.body.safeParse(req.body);
        if (!result.success) {
          return next(
            new AppError(
              "Invalid request body",
              400,
              "VALIDATION_ERROR",
              formatZodErrors(result.error)
            )
          );
        }
        req.body = result.data;
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}

function formatZodErrors(zodError) {
  return zodError.issues.map((issue) => ({
    field: issue.path.join("."),
    message: issue.message,
  }));
}
