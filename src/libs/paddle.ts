import { Environment, Paddle } from "@paddle/paddle-node-sdk";

import { env } from "../configs/env";
import { ApiError } from "../utils/api-error";

export const paddle: Paddle | null = true
  ? new Paddle(env.PADDLE_API_KEY!, {
      environment:
        env.PADDLE_ENVIRONMENT === "sandbox"
          ? Environment.sandbox
          : Environment.production,
    })
  : null;

export function getPaddleClient(): Paddle {
  if (!paddle) {
    throw new ApiError(
      503,
      "Payments are not configured",
      "PAYMENTS_NOT_CONFIGURED"
    );
  }

  return paddle;
}
