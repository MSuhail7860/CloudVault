
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  expect,
  test,
  type Dialog,
  type Page,
} from "@playwright/test";

const mailDirectory = process.env.E2E_MAIL_CAPTURE_DIRECTORY;
const apiBaseUrl =
  process.env.E2E_API_BASE_URL ?? "http://127.0.0.1:8000/api/v1";

if (!mailDirectory) {
  throw new Error("E2E mail capture directory was not configured");
}

interface CapturedEmail {
  to: string;
  text: string;
}

const readVerificationUrl = async (email: string): Promise<string> => {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    const files = await readdir(mailDirectory);

    for (const file of files) {
      const message = JSON.parse(
        await readFile(path.join(mailDirectory, file), "utf8"),
      ) as CapturedEmail;

      if (message.to !== email) continue;

      const url = message.text.match(/https?:\/\/\S+/)?.[0];
      if (url) return url;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("Local verification message was not captured");
};

const loginInBrowser = async (
  page: Page,
  email: string,
  password: string,
): Promise<void> => {
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page).toHaveURL("/");
  await expect(
    page.getByRole("complementary").getByRole("button", {
      name: "My Files",
    }),
  ).toBeVisible();
};

const openFileActionMenu = async (
  page: Page,
  fileName: string,
) => {
  const trigger = page.getByRole("button", {
    name: `More actions for ${fileName}`,
  });

  await trigger.click();

  const menu = page.getByRole("menu", {
    name: `More actions for ${fileName}`,
  });

  await expect(menu).toBeVisible();
  return menu;
};

const confirmMoveToTrash = async (
  page: Page,
  menu: Awaited<ReturnType<typeof openFileActionMenu>>,
): Promise<void> => {
  const moveToTrash = menu.getByRole("menuitem", {
    name: "Move to Trash",
    exact: true,
  });

  const dialogHandler = async (dialog: Dialog): Promise<void> => {
    await dialog.accept();
  };

  page.on("dialog", dialogHandler);

  try {
    await expect(moveToTrash).toBeVisible();
    await moveToTrash.click();

    await expect(
      page.getByRole("status").filter({
        hasText: "Moved",
      }),
    ).toBeVisible();
  } finally {
    page.off("dialog", dialogHandler);
  }
};

test.beforeEach(async ({ context }) => {
  const testClientId = `e2e-test-${randomUUID()}`;

  await context.setExtraHTTPHeaders({
    "x-test-client-id": testClientId,
  });
});

test("registration through account deletion and file lifecycle", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const email = `browser-${randomUUID()}@example.test`;
  const initialPassword = "Browser-owner-password-1";
  const verifiedPassword = "Browser-owner-password-2";

  let currentPassword = initialPassword;
  let accountDeletionScheduled = false;

  try {
    // Registration
    await page.goto("/register");
    await page.getByLabel("Full name").fill("Browser Test Owner");
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password", { exact: true }).fill(initialPassword);
    await page.getByLabel("Confirm password").fill(initialPassword);
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page).toHaveURL("/login");
    await expect(
      page.getByText(/Account created\. Check your email/),
    ).toBeVisible();

    // Email verification
    await page.goto(await readVerificationUrl(email));

    await expect(
      page.getByRole("heading", { name: "Verify your email" }),
    ).toBeVisible();

    await page
      .getByLabel("New password", { exact: true })
      .fill(verifiedPassword);

    await page.getByLabel("Confirm password").fill(verifiedPassword);

    await page
      .getByRole("button", { name: "Verify email and set password" })
      .click();

    await expect(
      page.getByRole("heading", { name: "Email verified" }),
    ).toBeVisible();

    currentPassword = verifiedPassword;
    await loginInBrowser(page, email, currentPassword);

    // Upload original file
    await page.locator('input[type="file"]').first().setInputFiles({
      name: "browser-lifecycle.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Browser lifecycle test file"),
    });

    await expect(
      page.getByText("browser-lifecycle.txt", { exact: true }),
    ).toBeVisible();

    // Check action menu positioning and download
    const originalMenu = await openFileActionMenu(
      page,
      "browser-lifecycle.txt",
    );

    const actionTrigger = page.getByRole("button", {
      name: "More actions for browser-lifecycle.txt",
    });

    const triggerBox = await actionTrigger.boundingBox();
    const menuBox = await originalMenu.boundingBox();

    const menuItems = originalMenu.getByRole("menuitem");
    await expect(menuItems.first()).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(menuItems.nth(1)).toBeFocused();

    await page.keyboard.press("End");
    await expect(menuItems.last()).toBeFocused();

    await page.keyboard.press("Home");
    await expect(menuItems.first()).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(originalMenu).toBeHidden();
    await expect(actionTrigger).toBeFocused();

    const focusLeavingMenu = await openFileActionMenu(
      page,
      "browser-lifecycle.txt",
    );
    await focusLeavingMenu.getByRole("menuitem").first().focus();
    await actionTrigger.focus();
    await expect(focusLeavingMenu).toBeVisible();

    await page
      .getByRole("complementary")
      .getByRole("button", { name: "My Files", exact: true })
      .focus();
    await expect(focusLeavingMenu).toBeHidden();

    await page.setViewportSize({ width: 1280, height: 240 });
    await actionTrigger.scrollIntoViewIfNeeded();
    const shortViewportMenu = await openFileActionMenu(
      page,
      "browser-lifecycle.txt",
    );
    const scrollMetrics = await shortViewportMenu.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      overflowY: getComputedStyle(element).overflowY,
    }));
    expect(scrollMetrics.overflowY).toBe("auto");
    expect(scrollMetrics.scrollHeight).toBeGreaterThan(
      scrollMetrics.clientHeight,
    );
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1280, height: 720 });

    const downloadMenu = await openFileActionMenu(
      page,
      "browser-lifecycle.txt",
    );

    if (!triggerBox || !menuBox) {
      throw new Error("Could not measure action menu bounding boxes");
    }

    expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(
      triggerBox.y + 1,
    );

    let downloadCount = 0;
    const downloadHandler = () => {
      downloadCount += 1;
    };
    page.on("download", downloadHandler);

    const downloadPromise = page.waitForEvent("download");
    await downloadMenu
      .getByRole("menuitem", { name: "Download", exact: true })
      .evaluate((button) => {
        const event = new MouseEvent("click", { bubbles: true });
        button.dispatchEvent(event);
        button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

    const download = await downloadPromise;
    await page.waitForTimeout(250);
    page.off("download", downloadHandler);
    expect(downloadCount).toBe(1);

    expect(download.suggestedFilename()).toBe("browser-lifecycle.txt");

    const downloadPath = await download.path();

    if (!downloadPath) {
      throw new Error("The browser download was not saved");
    }

    expect(await readFile(downloadPath)).toEqual(
      Buffer.from("Browser lifecycle test file"),
    );

    // Upload a new version
    const versionMenu = await openFileActionMenu(
      page,
      "browser-lifecycle.txt",
    );

    await versionMenu
      .getByRole("menuitem", { name: "Version History" })
      .click();

    const versionDialog = page.getByRole("dialog");

    await versionDialog
      .getByRole("button", { name: "Upload New Version" })
      .click();

    await versionDialog.locator('input[type="file"]').setInputFiles({
      name: "browser-lifecycle-v2.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Browser lifecycle version two"),
    });

    await expect(
      versionDialog.getByText("Version 1", { exact: true }),
    ).toBeVisible();

    await versionDialog
      .getByRole("button", { name: "Close dialog" })
      .click();

    const versionedFileName = "browser-lifecycle-v2.txt";

    await expect(
      page.getByText(versionedFileName, { exact: true }),
    ).toBeVisible();

    // Create a share link
    const shareMenu = await openFileActionMenu(
      page,
      versionedFileName,
    );

    await shareMenu
      .getByRole("menuitem", { name: "Share link" })
      .click();

    const shareDialog = page.getByRole("dialog");

    await shareDialog
      .getByRole("button", { name: "Create share link" })
      .click();

    const shareUrl = await shareDialog
      .getByLabel("Share URL")
      .inputValue();

    expect(shareUrl).toMatch(/^https?:\/\/.+\/api\/v1\/shared\/.+/);

    const sharedDownloadPromise = page.waitForEvent("download");

    await page.evaluate(
      (url) => window.location.assign(url),
      shareUrl,
    );

    const sharedDownload = await sharedDownloadPromise;

    expect(sharedDownload.suggestedFilename()).toBe(versionedFileName);

    const sharedDownloadPath = await sharedDownload.path();

    if (!sharedDownloadPath) {
      throw new Error("The shared download was not saved");
    }

    expect(await readFile(sharedDownloadPath)).toEqual(
      Buffer.from("Browser lifecycle version two"),
    );

    await shareDialog.getByRole("button", { name: "Done" }).click();

    // Create a folder
    await page
      .getByRole("button", {
        name: /Create folder Organize your files/,
      })
      .click();

    const folderDialog = page.getByRole("dialog");

    await folderDialog
      .getByLabel("Folder name")
      .fill("Browser test folder");

    await folderDialog
      .getByRole("button", { name: "Create folder", exact: true })
      .click();

    await expect(
      page.getByText("Browser test folder", { exact: true }),
    ).toBeVisible();

    // First trash operation
    const firstTrashMenu = await openFileActionMenu(
      page,
      versionedFileName,
    );

    await confirmMoveToTrash(page, firstTrashMenu);

    await page
      .getByRole("button", { name: "Trash", exact: true })
      .click();

    await expect(
      page.getByText(versionedFileName, { exact: true }),
    ).toBeVisible();

    // Restore file
    await page
      .getByRole("button", { name: "Restore", exact: true })
      .click();

    await page
      .getByRole("complementary")
      .getByRole("button", { name: "My Files", exact: true })
      .click();

    await expect(
      page.getByText(versionedFileName, { exact: true }),
    ).toBeVisible();

    // Second trash operation
    const secondTrashMenu = await openFileActionMenu(
      page,
      versionedFileName,
    );

    await confirmMoveToTrash(page, secondTrashMenu);

    await page
      .getByRole("button", { name: "Trash", exact: true })
      .click();

    await expect(
      page.getByText(versionedFileName, { exact: true }),
    ).toBeVisible();

    // Permanently delete file
    page.once("dialog", (dialog) => {
      void dialog.accept();
    });

    await page
      .getByRole("button", { name: "Delete", exact: true })
      .click();

    await expect(
      page.getByRole("status").filter({
        hasText: "permanently deleted",
      }),
    ).toBeVisible();

    // Verify expired session handling
    await page.evaluate(() => {
      sessionStorage.setItem(
        "cloudvault_access_token",
        "expired-access-token",
      );

      sessionStorage.setItem(
        "cloudvault_refresh_token",
        "expired-refresh-token",
      );
    });

    await page.goto("/");

    await expect(page).toHaveURL("/login");

    await expect(
      page.getByRole("heading", { name: "Welcome back" }),
    ).toBeVisible();

    // Change password
    await loginInBrowser(page, email, currentPassword);

    await page.getByRole("button", { name: /Browser Test Owner/ }).click();
    await page.getByText("Account Settings", { exact: true }).click();

    await expect(
      page.getByRole("heading", { name: "Account Settings" }),
    ).toBeVisible();

    await page.getByLabel("Current password").fill(currentPassword);

    await page
      .getByLabel("New password", { exact: true })
      .fill("Browser-owner-password-3");

    await page
      .getByLabel("Confirm new password", { exact: true })
      .fill("Browser-owner-password-3");

    await page
      .getByRole("button", { name: "Change password" })
      .click();

    await expect(page).toHaveURL("/login");

    await expect(
      page.getByText(/Password changed successfully/),
    ).toBeVisible();

    currentPassword = "Browser-owner-password-3";

    // Verify logout and protected-route handling
    await loginInBrowser(page, email, currentPassword);

    await page.getByRole("button", { name: /Browser Test Owner/ }).click();

    await page
      .getByRole("menuitem", { name: "Log Out" })
      .click();

    await expect(page).toHaveURL("/login");

    await page.goto("/");
    await expect(page).toHaveURL("/login");

    // Schedule account deletion
    await loginInBrowser(page, email, currentPassword);

    await page.getByRole("button", { name: /Browser Test Owner/ }).click();

    await page.getByText("Account Settings", { exact: true }).click();

    await page
      .getByRole("button", { name: "Delete account" })
      .click();

    const deletionDialog = page.getByRole("dialog");

    await deletionDialog
      .getByLabel("Current password")
      .fill(currentPassword);

    await deletionDialog
      .getByRole("checkbox")
      .check();

    await deletionDialog
      .getByRole("button", { name: "Delete my account" })
      .click();

    await expect(page).toHaveURL("/login");

    await expect(
      page.getByText(/Account deletion has been scheduled/),
    ).toBeVisible();

    accountDeletionScheduled = true;
  } finally {
    if (!accountDeletionScheduled) {
      try {
        const login = await fetch(`${apiBaseUrl}/auth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            email,
            password: currentPassword,
          }),
        });

        if (login.ok) {
          const { accessToken } = (await login.json()).data as {
            accessToken: string;
          };

          await fetch(`${apiBaseUrl}/auth/me`, {
            method: "DELETE",
            headers: {
              "content-type": "application/json",
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              currentPassword,
            }),
          });
        }
      } catch (error) {
        console.warn("E2E account cleanup failed:", error);
      }
    }
  }
});

test("verification errors and expired sessions do not expose protected pages", async ({
  page,
}) => {
  await page.goto(
    "/verify-email#token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  );

  await page
    .getByLabel("New password")
    .fill("Browser-owner-password-1");

  await page
    .getByLabel("Confirm password")
    .fill("Browser-owner-password-1");

  await page
    .getByRole("button", { name: "Verify email and set password" })
    .click();

  await expect(
    page.getByRole("heading", { name: "Verification unavailable" }),
  ).toBeVisible();

  await page.evaluate(() => {
    sessionStorage.setItem(
      "cloudvault_access_token",
      "invalid-access-token",
    );

    sessionStorage.setItem(
      "cloudvault_refresh_token",
      "invalid-refresh-token",
    );
  });

  await page.goto("/");

  await expect(page).toHaveURL("/login");

  await expect(
    page.getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
});
