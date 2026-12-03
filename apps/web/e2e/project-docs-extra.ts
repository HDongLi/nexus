// Pieces of the project docs walkthrough that do not fit elsewhere (2026-12-04 T-0092): two cases outside the
// twelve steps, each on its own project, and two parts of the twelve steps (the "skip all" round of step 5, the BOM
// part of step 11) moved here so project-docs.spec.ts stays under the 400-line ceiling. Nothing here decides anything
// about the page.
import { expect, type Page } from "@playwright/test";
import {
  BOM_DOC,
  UTF8_BOM,
  dropFiles,
  entryRow,
  listEntries,
  openDocs,
  panel,
  pathNav,
  putDoc,
  readDoc,
  stageOf as the,
  textDialog,
  treeNav,
  uploadList,
  uploadRow,
} from "./project-docs-kit.ts";

/**
 * 刚建的工程，文档目录还没建出来：打开文档页是空态，不是报错；新建一个文件夹，树和条目区立刻出现它
 * （设计 10「落点」：工程目录还没建出来时列目录回 404，页面按「还没有文档」的空态处理）。
 * 自己建工程、收尾删掉。给 page 已登录。
 */
export async function freshProjectCase(page: Page, stamp: string): Promise<void> {
  const made = await page.request.post("/api/v1/projects", {
    data: { slug: `e2e-docs-fresh-${stamp}`, displayName: "还没有文档的工程" },
  });
  expect(made.status()).toBe(201);
  const projectId = ((await made.json()) as { project: { id: string } }).project.id;
  try {
    await openDocs(page, projectId);
    // 文档根那一层的 404 当「这个工程还没有文档」，不当「取不到这一层的内容」。
    await expect(page.getByText("这个工程还没有文档。把文件或文件夹拖进来。")).toBeVisible();
    await expect(panel(page).getByRole("alert")).toHaveCount(0);
    await page.getByRole("button", { name: "新建文件夹", exact: true }).click();
    const input = page.getByRole("textbox", { name: "新文件夹的名字" });
    await input.fill("第一个文件夹");
    await input.press("Enter");
    await expect(entryRow(page, "第一个文件夹")).toBeVisible();
    await expect(
      treeNav(page).getByRole("button", { name: "第一个文件夹", exact: true }),
    ).toBeVisible();
  } finally {
    await page.request.delete(`/api/v1/projects/${projectId}`);
  }
}

/**
 * 移动和复制（选目标文件夹的对话框）、把条目拖到左边的文件夹身上是移动、把文件放到树的文件夹身上落在它里面、
 * 不是 UTF-8 的文本点开时对话框里说清（设计 10「改名、移动、新建」「复制」「投放区」「看和改文本」，
 * 规格 PD-30、PD-31、PD-34、PD-50）。十二步没有走到这几样，这里自己建工程补上；收尾删掉。给 page 已登录。
 */
export async function moveCopyDragCase(page: Page, stamp: string): Promise<void> {
  const made = await page.request.post("/api/v1/projects", {
    data: { slug: `e2e-docs-moves-${stamp}`, displayName: "移动复制的演示工程" },
  });
  expect(made.status()).toBe(201);
  const projectId = ((await made.json()) as { project: { id: string } }).project.id;
  try {
    putDoc(projectId, "甲.txt", "甲的内容");
    putDoc(projectId, "乙.txt", "乙的内容");
    // 扩展名是 .txt、字节不是 UTF-8：服务器是权威，读的时候回 422。
    putDoc(projectId, "坏文本.txt", new Uint8Array([0xff, 0xfe, 0xfd, 0x41]));
    putDoc(projectId, "目标/里面.txt", "里面");
    await openDocs(page, projectId);
    const names = async (dir: string): Promise<string[]> =>
      (await listEntries(page, projectId, dir)).map((entry) => entry.name);

    // 移动：目标就是它现在所在的文件夹时点不动；选了「目标」才动，动完原位置没了、目标里有了。
    await entryRow(page, "甲.txt").getByRole("button", { name: "移动 甲.txt" }).click();
    let dialog = page.getByRole("dialog", { name: "移动到…" });
    await expect(dialog.getByRole("button", { name: "移动到文档根" })).toBeDisabled();
    await expect(dialog.getByText("它现在就在这个文件夹里。")).toBeVisible();
    await dialog.getByRole("button", { name: "目标", exact: true }).click();
    await dialog.getByRole("button", { name: "移动到目标" }).click();
    await expect(dialog).toBeHidden();
    await expect(entryRow(page, "甲.txt")).toHaveCount(0);
    expect(await names("目标")).toEqual(["甲.txt", "里面.txt"]);

    // 复制：进到「目标」，把 甲.txt 复制到文档根：两处各一份，内容相同。
    await entryRow(page, "目标").getByText("目标", { exact: true }).click();
    await entryRow(page, "甲.txt").getByRole("button", { name: "复制 甲.txt" }).click();
    dialog = page.getByRole("dialog", { name: "复制到…" });
    await dialog.getByRole("button", { name: "文档根", exact: true }).click();
    await dialog.getByRole("button", { name: "复制到文档根" }).click();
    await expect(dialog).toBeHidden();
    await pathNav(page).getByRole("button", { name: "文档根" }).click();
    await expect(entryRow(page, "甲.txt")).toBeVisible();
    expect(await readDoc(page, projectId, "甲.txt")).toEqual(Buffer.from("甲的内容"));
    expect(await names("目标")).toEqual(["甲.txt", "里面.txt"]);

    // 拖到左边的文件夹身上是移动，不是上传：乙.txt 从文档根挪进「目标」。
    await entryRow(page, "乙.txt").dragTo(
      treeNav(page).getByRole("button", { name: "目标", exact: true }),
    );
    await expect(entryRow(page, "乙.txt")).toHaveCount(0);
    expect(await names("目标")).toEqual(["乙.txt", "甲.txt", "里面.txt"]);

    // 把文件放到树的文件夹身上：落在它里面（裁决 9）。
    await dropFiles(treeNav(page).getByRole("button", { name: "目标", exact: true }), [
      { name: "丙.txt", content: "落在文件夹里" },
    ]);
    await expect(uploadRow(page, "目标/丙.txt")).toContainText("完成", { timeout: 30_000 });
    expect(await readDoc(page, projectId, "目标/丙.txt")).toEqual(Buffer.from("落在文件夹里"));

    // 不是 UTF-8 的文本：点「编辑」，对话框里说清，没有正文。
    await entryRow(page, "坏文本.txt").getByRole("button", { name: "编辑 坏文本.txt" }).click();
    dialog = textDialog(page, "坏文本.txt");
    await expect(dialog).toContainText("不是 UTF-8 的文本");
    await dialog.getByRole("button", { name: "关闭" }).first().click();
    await expect(dialog).toBeHidden();
  } finally {
    await page.request.delete(`/api/v1/projects/${projectId}`);
  }
}

/**
 * 第 5 步的一段：待选的多于一行时清单顶上有「全部…」（规格 PD-52）——一次拖两个撞名的，点「全部跳过」，
 * 两行都标上「已存在，跳过」，盘上什么都没变。给 page 已登录、在文档页的根、第 5 步前三段已经走过。
 */
export async function allSkipRound(page: Page): Promise<void> {
  await dropFiles(panel(page), [
    { name: "报.txt", content: "又一个新内容" },
    { name: "中文名的文件.txt", content: "换掉下载我" },
  ]);
  await uploadList(page).getByRole("button", { name: "全部跳过" }).click();
  await expect(uploadRow(page, "报.txt").last()).toContainText("已存在，跳过");
  await expect(uploadRow(page, "中文名的文件.txt")).toContainText("已存在，跳过");
  for (const [path, bytes] of [
    ["报.txt", "新"],
    ["中文名的文件.txt", "下载我"],
  ] as const)
    expect(await readDoc(page, the().projectId, path)).toEqual(Buffer.from(bytes));
}

/**
 * 第 11 步的一段：带 BOM、CRLF 的种子文件在页面上改了保存，开头的三个字节和换行都原样（设计 10 裁决 4）。
 * BOM 是正文的第一个字符，多行框里看不见；光标挪到末尾接一行再保存。给 page 已登录、在文档页的根。
 */
export async function bomStaysOnSave(page: Page): Promise<void> {
  await entryRow(page, BOM_DOC)
    .getByRole("button", { name: `编辑 ${BOM_DOC}` })
    .click();
  const dialog = textDialog(page, BOM_DOC);
  const text = dialog.getByLabel("内容");
  // BOM 写成码位，不写成转义或看不见的字符本尊：源码里读的人看得出这儿有一个。
  await expect(text).toHaveValue(`${String.fromCodePoint(0xfeff)}第一行\n第二行\n`);
  await text.click();
  await text.press("Control+End");
  await text.pressSequentially("第三行");
  await text.press("Enter");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog).toBeHidden();
  expect(await readDoc(page, the().projectId, BOM_DOC)).toEqual(
    Buffer.concat([UTF8_BOM, Buffer.from("第一行\r\n第二行\r\n第三行\r\n")]),
  );
}
