import { DemoError } from "../../shared/errors";
import type { ElectronPageDriver } from "../electron-page-driver";
import { withTimeout } from "./timeouts";

// 页面正在提交导航时 Page.captureScreenshot 可能永远不返回（实测），所以截图一律带截止时间；健康截图实测最慢 241ms（3840×2160 的 fixture 页）
export const SCREENSHOT_TIMEOUT_MS = 3_000;

/** 截图，返回 base64 PNG；params 并在 Page.captureScreenshot 的参数上（format 默认 png）。 */
export async function captureScreenshot(
  driver: Pick<ElectronPageDriver, "send">,
  params: Record<string, unknown> = {},
): Promise<string> {
  const shot = await withTimeout(
    driver.send<{ data?: unknown }>("Page.captureScreenshot", { format: "png", ...params }),
    SCREENSHOT_TIMEOUT_MS,
    `截图 ${SCREENSHOT_TIMEOUT_MS}ms 内没有返回（页面可能正在跳转）`,
    "E_STEP_TIMEOUT",
  );
  if (typeof shot?.data !== "string" || shot.data === "") {
    throw new DemoError("E_UNSUPPORTED", "截图没有返回数据");
  }
  return shot.data;
}
