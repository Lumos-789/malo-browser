import { DemoError, type ErrorCode } from "../../shared/errors";

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  code: ErrorCode = "E_CDP_ATTACH_FAILED",
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DemoError(code, message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
