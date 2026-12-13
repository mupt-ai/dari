import { decodeRequestBody } from "./request_body.js";
import { HttpError } from "../http/errors.js";

export async function parseJsonRequest<T extends Record<string, unknown>>(request: Request): Promise<T> {
  let payload: unknown;
  try {
    const bytes = await decodeRequestBody(request.body ?? [], request.headers);
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Request body must be valid JSON.", "invalid_request_error");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new HttpError(400, "Request body must be a JSON object.", "invalid_request_error");
  }
  return payload as T;
}
