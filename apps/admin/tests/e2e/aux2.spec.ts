import { productAction } from "./product-delivery.ts";
// Exercise admin controls against the real engine.
import { expect, test, type Page } from "@playwright/test";
import { loadFixture, shoot, signIn } from "./helpers.ts";

/** A click right after `goto` can land before React hydrates and be lost, so it is repeated until line 2 shows; it is never sent once line 2 is there. */
async function addCustomItem(page: Page) {
  const line2 = page.getByLabel("Custom item title for line 2");
  await expect(async () => {
    if ((await line2.count()) === 0) await page.getByRole("button", { name: "Add custom item" }).click();
    await expect(line2).toBeVisible({ timeout: 2000 });
  }).toPass();
}

test.describe("Admin on real engine data", () => {
  test("saved views belong to the person: a view saved in one browser is there after signing in from another", async ({ page, browser }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/orders?financial_status=paid");
    const table = page.getByTestId("index-orders");
    await table.getByRole("button", { name: "Save as view" }).click();
    await table.getByLabel("Saved view", { exact: true }).fill("Paid orders");
    await table.getByRole("button", { name: "Save view", exact: true }).click();
    await expect(table.getByRole("link", { name: "Paid orders" })).toHaveAttribute("aria-current", "page");

    const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
    const page2 = await other.newPage();
    await signIn(page2, fx.keys.owner);
    await page2.goto("/orders");
    await expect(page2.getByTestId("index-orders").getByRole("link", { name: "Paid orders" })).toBeVisible();
    // The staff member has their own, empty list.
    await signIn(page2, fx.keys.staff);
    await page2.goto("/orders");
    await expect(page2.getByTestId("index-orders").getByRole("link", { name: "Paid orders" })).toHaveCount(0);
    await other.close();

    // Deleting the view removes it for the person.
    await page.goto("/orders");
    await table.getByRole("link", { name: "Paid orders" }).click();
    await page.getByRole("button", { name: /Delete view Paid orders/ }).click();
    await expect(table.getByRole("link", { name: "Paid orders" })).toHaveCount(0);
  });

  test("order timeline: a staff comment is stored with its author and time, and is there after a reload", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.staff);
    await page.goto(`/orders/${fx.plainOrder.number}`);
    const input = page.getByRole("textbox", { name: "Leave a comment" });
    await input.focus();
    const post = page.getByRole("button", { name: "Post" });
    await expect(post).toBeDisabled();
    await input.fill("Called the customer: reship in the blue box.");
    await post.click();
    await expect(page.getByRole("status").filter({ hasText: `Comment added to order #${fx.plainOrder.number}` })).toBeVisible();
    await page.reload();
    const comment = page.getByTestId("timeline-comment").filter({ hasText: "reship in the blue box" });
    await expect(comment).toBeVisible();
    await expect(page.getByText("Comment by Sam Staff")).toBeVisible();
    await shoot(page, "order-timeline", `/orders/${fx.plainOrder.number}`);
  });

  test("product: cost per item, shipping weight and sell-when-out-of-stock are stored and read back", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto(`/products/${fx.productId}`);
    await productAction(page, "Edit options");
    const cost = page.getByLabel(/Cost per item for/).first();
    const weight = page.getByLabel(/Shipping weight for/).first();
    const oos = page.getByLabel(/Sell when out of stock for/).first();
    await expect(cost).toBeEnabled();
    await expect(oos).not.toBeChecked();
    await cost.fill("4.25");
    await weight.fill("340");
    await oos.check({ force: true });
    await page.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Changes saved." })).toBeVisible();
    await page.reload();
    await productAction(page, "Edit options");
    await expect(page.getByLabel(/Cost per item for/).first()).toHaveValue("4.25");
    await expect(page.getByLabel(/Shipping weight for/).first()).toHaveValue("340");
    await expect(page.getByLabel(/Sell when out of stock for/).first()).toBeChecked();
    // Bad input is refused in the form, nothing is sent.
    await page.getByLabel(/Cost per item for/).first().fill("-3");
    await page.getByTestId("save-bar").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /Cost per item for Small. Enter a nonnegative USD amount with up to 2 decimal places/ })).toBeVisible();
    await page.getByRole("button", { name: "Discard" }).click();
    await shoot(page, "product-cost-weight", `/products/${fx.productId}`);
  });

  test("keys: an owner mints a key, sees the secret once, the key works, and revoking it ends it", async ({ page, browser }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/keys");
    await expect(page.getByTestId("keys-table")).toBeVisible();
    await page.getByRole("button", { name: "Add API key" }).click();
    const addDialog = page.getByRole("dialog", { name: "Add API or agent key" });
    await addDialog.getByRole("combobox", { name: "Type" }).click();
    await page.getByRole("option", { name: "Person", exact: true }).click();
    await expect(addDialog.getByRole("combobox", { name: "Role" })).toHaveText("Staff");
    await addDialog.getByLabel("Name", { exact: true }).fill("Night shift");
    await addDialog.getByRole("button", { name: "Add user", exact: true }).click();
    const secretBox = page.getByTestId("minted-key");
    await expect(secretBox).toHaveText(/^cmk_[A-Za-z0-9_-]{43}$/);
    const secret = (await secretBox.textContent())!;
    // The secret is shown once, in the dialog; closing it is the only way to dismiss it.
    await addDialog.getByRole("button", { name: "I have copied it" }).click();
    await expect(addDialog).toHaveCount(0);
    await shoot(page, "keys", "/keys").catch(() => {});

    // Once: a reload (and the directory) never shows it again, and it is nowhere in the page.
    await page.goto("/keys");
    await expect(page.getByTestId("minted-key")).toHaveCount(0);
    expect(await page.evaluate((s) => document.documentElement.innerHTML.includes(s), secret)).toBe(false);
    await page.getByRole("tab", { name: "All", exact: true }).click();
    const row = page.getByTestId("key-row").filter({ hasText: "Night shift" });
    await expect(row).toContainText("Active");

    // The new key signs in.
    const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
    const page2 = await other.newPage();
    await signIn(page2, secret);

    // Revoke it: the row says revoked and the key no longer signs in.
    await row.getByRole("button", { name: "More actions for Night shift" }).click();
    await page.getByRole("menuitem", { name: "Revoke" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /Revoked "Night shift"/ })).toBeVisible();
    await expect(row).toContainText("Revoked");
    await page2.context().clearCookies();
    await page2.goto("/sign-in");
    await page2.getByLabel("Staff sign-in key").fill(secret);
    await page2.getByRole("button", { name: "Sign in" }).click();
    await expect(page2.getByRole("alert").filter({ hasText: /revoked/i })).toBeVisible();
    await other.close();

    // Staff cannot see the directory.
    await signIn(page, fx.keys.staff);
    await page.goto("/keys");
    await expect(page.getByRole("main").getByText("Owner access required")).toBeVisible();
  });

  test("blog posts: edit a post with the save bar, delete another, and bulk-delete from the list", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    // Legacy /content/articles links open the blog post list and editor.
    await page.goto("/content/articles");
    await expect(page).toHaveURL(/\/content\/blog-posts$/);
    await expect(page.getByRole("heading", { name: "Content", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Content pages" }).getByRole("link", { name: "Blog posts" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Spring lookbook")).toBeVisible();
    await shoot(page, "articles-list", "/content/blog-posts");

    await page.goto(`/content/articles/${fx.articles.edit}`);
    await expect(page).toHaveURL(new RegExp(`/content/blog-posts/${fx.articles.edit}$`));
    await page.getByLabel("Title", { exact: true }).fill("Spring lookbook 2027");
    await page.getByRole("radio", { name: "Draft" }).check();
    await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
    await page.getByRole("button", { name: /^(Save draft|Unpublish)$/ }).click();
    await expect(page.getByRole("status").filter({ hasText: "Changes saved." })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Spring lookbook 2027");
    await page.getByRole("button", { name: "Change visibility" }).click();
    await expect(page.getByRole("radio", { name: "Draft" })).toBeChecked();
    await shoot(page, "article-edit", `/content/blog-posts/${fx.articles.edit}`);

    await page.goto(`/content/blog-posts/${fx.articles.remove}`);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Delete blog post" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete blog post" }).click();
    await expect(page).toHaveURL(/\/content\/blog-posts$/);
    await expect(page.getByText("Old announcement")).toHaveCount(0);

    // Bulk delete on the list.
    await page.getByRole("checkbox", { name: "Select Care guide" }).check();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Delete Care guide?" });
    await expect(confirmation).toContainText("This cannot be undone.");
    await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /Deleted|approval/i })).toBeVisible();
    await expect(page.getByText("Care guide")).toHaveCount(0);
  });

  test("create order: the empty Drafts list points at Create order, and the form makes a draft order", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto("/drafts");
    await expect(page.getByTestId("index-empty")).toContainText("Draft orders you create");
    await shoot(page, "drafts-empty", "/drafts");
    await page.getByTestId("index-empty").getByRole("link", { name: "Create order" }).click();
    await expect(page).toHaveURL(/\/drafts\/new$/);
    await page.getByLabel("Quantity for line 1").fill("2");
    await addCustomItem(page);
    await page.getByLabel("Custom item title for line 2").fill("Gift wrap");
    await page.getByLabel("Price for line 2").fill("3.50");
    await page.getByLabel("Customer email").fill("phone.buyer@example.com");
    await page.getByLabel("Shipping name").fill("Courier");
    await page.getByLabel("Shipping price").fill("4.00");
    await page.getByLabel("Quantity for line 1").fill("2");
    await page.getByRole("button", { name: "Create draft order" }).click();
    // A new draft opens on its own page and appears in the list.
    await expect(page).toHaveURL(/\/drafts\/[0-9a-f-]{36}$/);
    await page.goto("/drafts");
    const row = page.getByTestId("index-drafts").getByRole("row").filter({ hasText: "phone.buyer@example.com" });
    await expect(row).toBeVisible();
    await expect(row).toContainText("Open");
    await shoot(page, "drafts-list", "/drafts");

    // A bad custom price is refused in the form.
    await page.goto("/drafts/new");
    await addCustomItem(page);
    await page.getByLabel("Custom item title for line 2").fill("Free thing");
    await page.getByRole("button", { name: "Create draft order" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Custom item 2. Enter a price. Use 0 for a free product." })).toBeVisible();

    // The Orders page carries the same entry point.
    await page.goto("/orders");
    await expect(page.getByTestId("page-actions").getByRole("link", { name: "Create order" })).toBeVisible();
  });

  test("returns: request with a reason from the order page, then approve and decline from the list in bulk", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    await page.goto(`/orders/${fx.plainOrder.number}/return`);
    await page.getByRole("checkbox", { name: /^Return / }).first().click();
    await page.getByLabel(/Return quantity for/).first().fill("1");
    await page.getByLabel(/Return reason for/).first().click();
    await page.getByRole("option", { name: "Damaged or defective" }).click();
    await page.getByRole("button", { name: "Request return" }).click();
    // The order's Return flow opens the new return's page once the request is made.
    await page.waitForURL(/\/returns\/[^/]+$/);

    await page.goto("/returns");
    const table = page.getByTestId("index-returns");
    await expect(page.getByText(/Coming soon/i)).toHaveCount(0);
    await expect(table.getByRole("row")).toHaveCount(3); // header and the two requested returns
    await shoot(page, "returns-list", "/returns");
    const boxes = table.getByRole("checkbox", { name: /Select (?!all)/ });
    const selectedReturn = await boxes.first().getAttribute("aria-label");
    expect(selectedReturn).toMatch(/^Select #\d+-R\d+$/);
    await boxes.first().check();
    await expect(table.getByRole("checkbox", { name: /Select (?!all)/, checked: true })).toHaveCount(1);
    await table.getByRole("button", { name: "Approve returns" }).click();
    const approval = page.getByRole("dialog", { name: "Approve 1 return?" });
    await expect(approval.getByRole("paragraph")).toHaveText(`${selectedReturn!.slice("Select ".length)}. Approving opens the return. If a request includes replacement items, their stock is reserved. Approval can notify customers. Receive items and settle balances separately.`);
    await expect(approval).toContainText("Approval can notify customers");
    await expect(approval).toContainText("replacement items, their stock is reserved");
    await expect(approval).toContainText("Receive items and settle balances separately");
    await approval.getByRole("button", { name: "Approve returns" }).click();
    await expect(page.getByRole("status").filter({ hasText: /done|approval/i })).toBeVisible();
    await page.goto("/returns?status=requested");
    await expect(table.getByRole("row")).toHaveCount(2); // header and one still requested
    await table.getByRole("checkbox", { name: /Select (?!all)/ }).first().check();
    await table.getByRole("button", { name: "Decline returns" }).click();
    await page.getByRole("dialog", { name: "Decline returns" }).getByRole("button", { name: "Decline returns" }).click();
    await expect(page.getByRole("status").filter({ hasText: /done|approval/i })).toBeVisible();
    await page.goto("/returns?status=declined");
    await expect(table.getByRole("row")).toHaveCount(2);
  });

  test("gift cards, inventory and products read the real engine: no coming-soon banners, real rows", async ({ page }) => {
    const fx = loadFixture();
    await signIn(page, fx.keys.owner);
    for (const [url, heading, text] of [
      ["/gift-cards", "Gift cards", /25\.00/],
      ["/inventory", "Inventory", /Heavyweight Cotton Tee/],
      ["/products", "Products", /Heavyweight Cotton Tee/],
      ["/customers", "Customers", /Maya Buyer/],
    ] as const) {
      await page.goto(url);
      await expect(page.getByRole("heading", { name: heading === "Customers" ? heading : "Products", exact: true })).toBeVisible();
      if (heading !== "Customers") {
        await expect(page.getByRole("navigation", { name: "Products pages" }).getByRole("link", { name: heading, exact: true })).toHaveAttribute("aria-current", "page");
      }
      await expect(page.getByText(/Coming soon/i)).toHaveCount(0);
      await expect(page.getByText(text).first()).toBeVisible();
    }
    await shoot(page, "inventory", "/inventory");
    await shoot(page, "gift-cards", "/gift-cards");
  });
});
