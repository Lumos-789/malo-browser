import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DemoError } from "../../src/shared/errors";
import { uploadFile } from "../../src/main/malo/actions/input";
import type { PageContext } from "../../src/main/malo/frames";
import type { SessionInternals } from "../../src/main/malo/session-internals";

const U1 = "http://127.0.0.1/a";

/** 跑一次上传，拿到它抛出的错误（没抛就返回 null） */
async function failureOf(pending: Promise<string>): Promise<DemoError | null> {
  return pending.then(
    () => null,
    (error: unknown) => error as DemoError,
  );
}

function uploadSession(objectId?: string, exceptionDetails?: unknown) {
  const uploadFiles = vi.fn(async () => undefined);
  const send = vi.fn(async (method: string) => {
    if (method === "Runtime.evaluate") return { result: objectId ? { objectId } : {}, exceptionDetails };
    return {};
  });
  const session = {
    driver: { uploadFiles, send },
    assertOpen: vi.fn(),
    touch: vi.fn(),
    record: vi.fn(),
  } as unknown as SessionInternals;
  return { session, uploadFiles, send };
}

const topPage = { frame: null } as unknown as PageContext;
const inFrame = (index: number) =>
  ({ frame: { index, url: U1, path: [0] } }) as unknown as PageContext;

const tmpDirs: string[] = [];

async function workdir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "malo-upload-file-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("upload_file：文件在主机上必须真的可读", () => {
  it("存在的文件照常放到输入框上", async () => {
    const dir = await workdir();
    const file = path.join(dir, "report.txt");
    await writeFile(file, "hello");
    const { session, uploadFiles } = uploadSession();

    await expect(uploadFile(session, topPage, { type: "upload_file", selector: "#f", files: [file] })).resolves.toBe(
      `uploaded 1 file(s) to #f`,
    );
    expect(uploadFiles).toHaveBeenCalledWith("#f", [file]);
  });

  it("不存在的路径：400 点名路径与原因，不碰输入框", async () => {
    const { session, uploadFiles } = uploadSession();
    const missing = path.join(os.tmpdir(), "malo-upload-file-does-not-exist", "nope.txt");

    const error = await failureOf(uploadFile(session, topPage, { type: "upload_file", selector: "#f", files: [missing] }));
    expect(error).toMatchObject({ code: "E_BAD_REQUEST" });
    expect(error?.message).toContain("upload_file");
    expect(error?.message).toContain(missing);
    expect(error?.message).toContain("ENOENT");
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("目录不是文件：400 点名路径", async () => {
    const dir = await workdir();
    const { session, uploadFiles } = uploadSession();

    await expect(uploadFile(session, topPage, { type: "upload_file", selector: "#f", files: [dir] })).rejects.toMatchObject({
      code: "E_BAD_REQUEST",
      message: expect.stringContaining(dir),
    });
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("不可读的文件：400 点名路径与原因", async () => {
    const dir = await workdir();
    const file = path.join(dir, "locked.txt");
    await writeFile(file, "secret");
    await chmod(file, 0o000);
    const { session, uploadFiles } = uploadSession();

    try {
      const error = await failureOf(uploadFile(session, topPage, { type: "upload_file", selector: "#f", files: [file] }));
      expect(error).toMatchObject({ code: "E_BAD_REQUEST" });
      expect(error?.message).toContain(file);
      expect(error?.message).toContain("EACCES");
    } finally {
      await chmod(file, 0o600);
    }
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("一个坏路径拖累整批：任何一个文件不可用都不碰输入框", async () => {
    const dir = await workdir();
    const good = path.join(dir, "good.txt");
    await writeFile(good, "ok");
    const { session, uploadFiles } = uploadSession();

    await expect(
      uploadFile(session, topPage, { type: "upload_file", selector: "#f", files: [good, path.join(dir, "gone.txt")] }),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST", message: expect.stringContaining("gone.txt") });
    expect(uploadFiles).not.toHaveBeenCalled();
  });

  it("iframe 里的上传走同一道检查", async () => {
    const dir = await workdir();
    const file = path.join(dir, "in-frame.txt");
    await writeFile(file, "from frame");
    const missing = path.join(dir, "gone.txt");

    const refused = uploadSession("object-1");
    await expect(
      uploadFile(refused.session, inFrame(0), { type: "upload_file", selector: "#f", files: [missing] }),
    ).rejects.toMatchObject({ code: "E_BAD_REQUEST", message: expect.stringContaining(missing) });
    expect(refused.send).not.toHaveBeenCalled();

    const allowed = uploadSession("object-1");
    await expect(
      uploadFile(allowed.session, inFrame(0), { type: "upload_file", selector: "#f", files: [file] }),
    ).resolves.toBe("uploaded 1 file(s) to #f in iframe 0");
    expect(allowed.send).toHaveBeenCalledWith("DOM.setFileInputFiles", { objectId: "object-1", files: [file] });
  });
});
