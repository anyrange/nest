// Opening an attachment: what the window does with each kind, and what the main process lets through.
import { assert, describe, it } from "vite-plus/test";

import { checkedFileUrl, checkedPath, runsWhenOpened, safeName } from "../electron/open.ts";
import { attachmentName, openTarget } from "../web/src/lib/attachments.ts";

const urlOf = (id: string) => `/nest/attachments/${id}?token=t`;

describe("openTarget", () => {
  it("shows an image in the viewer and opens any other file outside", () => {
    assert.deepStrictEqual(
      openTarget({ id: "a1", mediaType: "image/png", name: "shot.png" }, urlOf),
      {
        kind: "image",
        name: "shot.png",
        src: "/nest/attachments/a1?token=t",
      },
    );
    assert.deepStrictEqual(openTarget({ id: "a2", mediaType: "application/pdf" }, urlOf), {
      kind: "file",
      name: "Attachment",
      url: "/nest/attachments/a2?token=t",
    });
    assert.deepStrictEqual(openTarget({ data: "AAAA", mediaType: "image/gif" }, urlOf), {
      kind: "image",
      name: "image/gif",
      src: "data:image/gif;base64,AAAA",
    });
  });

  it("opens a file on disk by its path, and a page in the browser", () => {
    assert.deepStrictEqual(openTarget({ path: "/tmp/notes/plan.md" }, urlOf), {
      kind: "path",
      name: "plan.md",
      path: "/tmp/notes/plan.md",
    });
    assert.deepStrictEqual(openTarget({ url: "https://example.com/a/b.html?x=1" }, urlOf), {
      kind: "link",
      name: "b.html",
      url: "https://example.com/a/b.html?x=1",
    });
    assert.strictEqual(
      openTarget({ url: "https://example.com/cat.jpg", mediaType: "image/jpeg" }, urlOf).kind,
      "image",
    );
  });

  it("names an attachment by its own name first", () => {
    assert.strictEqual(attachmentName({ path: "/a/b.txt", name: "Brief" }), "Brief");
    assert.strictEqual(attachmentName({ path: String.raw`C:\a\b.txt` }), "b.txt");
  });
});

describe("the main process's checks", () => {
  it("takes only an absolute, normal path", () => {
    assert.strictEqual(checkedPath("/Users/me/plan.md"), "/Users/me/plan.md");
    assert.strictEqual(checkedPath("plan.md"), undefined);
    assert.strictEqual(checkedPath("/Users/me/../other/plan.md"), undefined);
    assert.strictEqual(checkedPath("/a\0b"), undefined);
    assert.strictEqual(checkedPath(42), undefined);
  });

  it("fetches only the backend's attachments and data URLs", () => {
    const backend = "http://127.0.0.1:5123/";
    assert.strictEqual(
      checkedFileUrl("http://127.0.0.1:5123/nest/attachments/a1?token=t", backend),
      "http://127.0.0.1:5123/nest/attachments/a1?token=t",
    );
    // One of a machine it reaches.
    const there = "http://127.0.0.1:5123/nest/machines/m1/app/nest/attachments/a1?token=t";
    assert.strictEqual(checkedFileUrl(there, backend), there);
    assert.strictEqual(
      checkedFileUrl("http://127.0.0.1:5123/nest/machines/m1/attachments/a1", backend),
      undefined,
    );
    assert.strictEqual(
      checkedFileUrl("data:text/plain;base64,aGk=", backend),
      "data:text/plain;base64,aGk=",
    );
    assert.strictEqual(checkedFileUrl("http://127.0.0.1:5123/api/projects", backend), undefined);
    assert.strictEqual(checkedFileUrl("http://evil.test/nest/attachments/a1", backend), undefined);
    assert.strictEqual(checkedFileUrl("file:///etc/passwd", backend), undefined);
  });

  it("shows a program in Finder rather than running it", () => {
    assert.isTrue(runsWhenOpened("/x/install.command", 0o644));
    assert.isTrue(runsWhenOpened("/x/Tool.APP", 0o644));
    assert.isTrue(runsWhenOpened("/x/script", 0o755));
    assert.isFalse(runsWhenOpened("/x/report.pdf", 0o644));
  });

  it("writes a downloaded attachment under a plain name", () => {
    assert.strictEqual(safeName("../../etc/passwd"), "passwd");
    assert.strictEqual(safeName(String.raw`..\..\boot.ini`), "boot.ini");
    assert.strictEqual(safeName(".hidden"), "hidden");
    assert.strictEqual(safeName(""), "attachment");
    assert.strictEqual(safeName("a:b?.png"), "a_b_.png");
  });
});
