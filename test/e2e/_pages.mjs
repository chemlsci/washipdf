// PDF を開くと、1 ページ目の編集画面が開く。ページ整理の画面（.card の一覧）で続ける試験は、これで一覧へ切り替える
export async function toPages(page, o = {}) {
  await page.waitForSelector(".card, .editor", o);
  if (!(await page.$(".card"))) {
    await page.locator('.rail button[role="tab"]').first().click();
    await page.waitForSelector(".card", o);
  }
}
