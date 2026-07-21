import { randomUUID } from "node:crypto";
import type { Browser, BrowserContext, Response } from "playwright-core";
import chalk from "chalk";
import { Camoufox } from "camoufox-js";
import type { LaunchOptions } from "camoufox-js";
import { validateTargetUrl } from "./policy.js";
import { DEFAULT_ACTION_TIMEOUT_MS, DEFAULT_MAX_CHARS, DEFAULT_MAX_ELEMENTS, DEFAULT_WAIT_STRATEGY, MAX_SESSIONS, SESSION_CLOSE_GRACE_MS, SESSION_TTL_MS } from "./config.js";
import type { SessionRecord, SlotRelease, WaitStrategy } from "./types.js";
import type { SessionActionToolInput, SessionCloseToolInput, SessionNavigateToolInput, SessionResumeToolInput, SessionSnapshotToolInput, SessionStartToolInput, SequenceAction } from "./schemas.js";
import { acquireBrowserSlot, browserContextOptions, buildCamoufoxOptions, closeBrowser, installRequestGuard, killOrphanCamoufoxProcesses, launchCamoufoxBrowser, runGuardedPageRead, settleAndAssertSafe, trackBrowser, validateBrowserOptionsInput } from "./browser-runtime.js";
import { createDiagnosticsCollector } from "./diagnostics.js";
import { buildBrowsePayload, buildSnapshotPayload } from "./extractors.js";
import { maybeDetectCaptcha } from "./captcha.js";
import { buildSuccessContent, buildToolError } from "./responses.js";
import { isLocalOperationTimeout, runSequenceAction } from "./sequence.js";
import { applyStealthProfile, defaultHeadlessMode, describeError, getProxySecrets, getProxyServer, redactUrl, sanitizeErrorMessage, selectOperatingSystem } from "./utils.js";

let reservedSessions = 0;
const sessions = new Map<string, SessionRecord>();

export function activeSessionCount(): number { return sessions.size; }

export function sessionExpiresAt(session: SessionRecord): string {
  return new Date(session.expiresAt).toISOString();
}

export function resetSessionTtl(session: SessionRecord): void {
  clearTimeout(session.timer);
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  session.timer = setTimeout(() => {
    void closeSession(session.id, "expired");
  }, SESSION_TTL_MS);
}

export function reserveSessionSlot(): boolean {
  if (reservedSessions >= MAX_SESSIONS) {
    return false;
  }

  reservedSessions += 1;
  return true;
}

export function releaseSessionSlot(): void {
  reservedSessions = Math.max(0, reservedSessions - 1);
}

export async function closeSessionNow(session: SessionRecord, reason: string): Promise<boolean> {
  if (session.closed) {
    return false;
  }

  session.closing = true;
  session.closed = true;
  sessions.delete(session.id);
  clearTimeout(session.timer);
  console.error(chalk.blue(`[Camoufox] Closing session ${session.id} (${reason}).`));
  try {
    if (session.browser) {
      await closeBrowser(session.browser);
    } else {
      // 持久化模式：直接关闭 context（等价于关闭浏览器）
      try {
        await session.context.close();
      } catch (e) {
        console.error(chalk.yellow(`[Camoufox] Context close failed: ${e}`));
      }
    }

    // 兜底清理：杀死所有残留的 camoufox 进程（Windows 下常见两个进程只关闭一个的问题）
    try {
      killOrphanCamoufoxProcesses();
    } catch {
      // 忽略清理失败
    }
  } finally {
    session.releaseSlot();
    releaseSessionSlot();
  }
  return true;
}

export async function closeSession(sessionId: string, reason: string): Promise<boolean> {
  const session = sessions.get(sessionId);
  if (!session) {
    return false;
  }

  session.closing = true;
  sessions.delete(sessionId);
  clearTimeout(session.timer);
  await waitForSessionOperationCloseGrace(session);
  return closeSessionNow(session, reason);
}

export async function waitForSessionOperationCloseGrace(session: SessionRecord): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      session.op.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SESSION_CLOSE_GRACE_MS);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function closeActiveSessions(): Promise<void> {
  const ids = Array.from(sessions.keys());
  await Promise.all(ids.map((id) => closeSession(id, "shutdown")));
}

export async function getSession(sessionId: string): Promise<SessionRecord> {
  const session = sessions.get(sessionId);
  if (!session) {
    throw new Error(`Unknown or closed session: ${sessionId}`);
  }

  if (Date.now() > session.expiresAt) {
    await closeSession(sessionId, "expired");
    throw new Error(`Session expired: ${sessionId}`);
  }

  resetSessionTtl(session);
  return session;
}

export async function runSessionExclusive<T>(
  session: SessionRecord,
  operation: () => Promise<T>,
): Promise<T> {
  const run = session.op.catch(() => undefined).then(async () => {
    if (session.closing || session.closed) {
      throw new Error(`Session is closing or closed: ${session.id}`);
    }

    try {
      return await operation();
    } catch (error) {
      if (isLocalOperationTimeout(error)) {
        await closeSessionNow(session, "operation-timeout");
      }
      throw error;
    }
  });

  session.op = run.then(() => undefined, () => undefined);
  return run;
}

export async function navigateSession(
  session: SessionRecord,
  url: string,
  waitStrategy?: WaitStrategy,
  timeout?: number,
): Promise<Response | null> {
  const safeUrl = redactUrl(url);
  const targetUrl = await validateTargetUrl(url);
  session.rawUrls.push(url);

  try {
    const response = await session.page.goto(targetUrl.toString(), {
      waitUntil: waitStrategy ?? session.waitStrategy,
      timeout: timeout ?? DEFAULT_ACTION_TIMEOUT_MS * 6,
    });
    session.lastNavigationResponse = response;
    await settleAndAssertSafe(session.page, session.requestGuard);
    return response;
  } catch (navigationError) {
    const navigationErrorMessage = describeError(navigationError).toLowerCase();
    if (/\b(?:127\.0\.0\.1|localhost|ip6-localhost|ip6-loopback|::1)\b/.test(navigationErrorMessage)) {
      throw new Error(`Blocked unsafe browser request to ${safeUrl}.`, { cause: navigationError });
    }

    session.requestGuard.assertAllowed();
    throw navigationError;
  }
}

export async function handleSessionStart(input: SessionStartToolInput) {
  const effectiveInput = applyStealthProfile({
    ...input,
    captchaPolicy: input.captchaPolicy ?? "pause",
  });

  if (!reserveSessionSlot()) {
    return buildToolError(`Too many active sessions. Maximum is ${MAX_SESSIONS}.`);
  }

  let release: SlotRelease | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let persistentBrowser: Browser | undefined;
  try {
    await validateBrowserOptionsInput(effectiveInput);
    release = await acquireBrowserSlot();
    const selectedOS = selectOperatingSystem(effectiveInput.os);
    const waitStrategy = effectiveInput.waitStrategy ?? DEFAULT_WAIT_STRATEGY;
    const headlessMode = defaultHeadlessMode(effectiveInput.headless);

    const isPersistent = Boolean(effectiveInput.user_data_dir);
    const opts = buildCamoufoxOptions(effectiveInput, selectedOS, headlessMode);

    if (isPersistent) {
      // 持久化模式：Camoufox 返回 BrowserContext
      const ctx = await Camoufox<string, BrowserContext>({
        ...opts,
        user_data_dir: effectiveInput.user_data_dir,
      } as LaunchOptions & { user_data_dir: string });
      context = ctx;
      // 在持久化模式下，直接使用 BrowserContext，没有单独的 Browser 实例
      // 将 context 本身作为 "browser" 存入，closeSession 时关闭 context
      browser = undefined as unknown as Browser;
      persistentBrowser = ctx as unknown as Browser;
    } else {
      browser = await launchCamoufoxBrowser(opts);
      trackBrowser(browser);
      context = await browser.newContext(browserContextOptions(effectiveInput));
    }

    const requestGuard = await installRequestGuard(context);
    const page = await context.newPage();
    requestGuard.watchPage(page);

    const id = `sess_${randomUUID()}`;
    const rawUrls = [getProxyServer(effectiveInput.proxy)].filter((rawUrl): rawUrl is string => Boolean(rawUrl));
    const secrets = getProxySecrets(effectiveInput.proxy);
    const now = Date.now();
    const session: SessionRecord = {
      id,
      browser,
      context,
      page,
      pages: [page],
      currentPageIndex: 0,
      requestGuard,
      diagnostics: createDiagnosticsCollector(page, effectiveInput, rawUrls, secrets),
      selectedOS,
      waitStrategy,
      releaseSlot: release,
      rawUrls,
      secrets,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      timer: setTimeout(() => {
        void closeSession(id, "expired");
      }, SESSION_TTL_MS),
      lastNavigationResponse: null,
      op: Promise.resolve(),
      closing: false,
      closed: false,
    };

    // 监听 context 新页面（window.open / target=_blank 等）自动加入追踪
    context.on("page", (newPage) => {
      requestGuard.watchPage(newPage);
      if (!session.pages.includes(newPage)) {
        session.pages.push(newPage);
      }
    });

    sessions.set(id, session);
    browser = undefined;
    release = undefined;

    return buildSuccessContent({
      sessionId: id,
      expiresAt: sessionExpiresAt(session),
      browser: "camoufox",
      selectedOS,
      headlessMode,
      stealthProfile: effectiveInput.stealthProfile,
      captchaPolicy: effectiveInput.captchaPolicy ?? "pause",
    });
  } catch (error) {
    if (browser) {
      await closeBrowser(browser);
    }
    if (persistentBrowser) {
      await closeBrowser(persistentBrowser);
    }
    if (release) {
      release();
    }
    releaseSessionSlot();
    const errorMessage = sanitizeErrorMessage(
      describeError(error),
      [getProxyServer(effectiveInput.proxy)].filter((rawUrl): rawUrl is string => Boolean(rawUrl)),
      getProxySecrets(effectiveInput.proxy),
    );
    return buildToolError(`Failed to start browser session. Error: ${errorMessage}`);
  }
}

export function sessionSanitizedError(error: unknown, session?: SessionRecord, extraRawUrls: string[] = []): string {
  const rawUrls = session ? [...session.rawUrls, ...extraRawUrls] : extraRawUrls;
  const secrets = session?.secrets ?? [];
  return sanitizeErrorMessage(describeError(error), rawUrls, secrets);
}

export async function buildSessionSnapshotResult(
  session: SessionRecord,
  input: SessionSnapshotToolInput,
) {
  const snapshot = await runGuardedPageRead(
    session.page,
    session.requestGuard,
    () => buildSnapshotPayload(
      session.page,
      session.lastNavigationResponse,
      input.maxChars ?? DEFAULT_MAX_CHARS,
      input.maxElements ?? DEFAULT_MAX_ELEMENTS,
      input.selector,
    ),
  );
  const basePayload = { sessionId: session.id, expiresAt: sessionExpiresAt(session), ...snapshot };
  if (input.captchaPolicy) {
    const { mergedPayload, captchaScreenshot } = await maybeDetectCaptcha(
      session.page,
      session.lastNavigationResponse,
      basePayload,
      input.captchaPolicy,
      redactUrl(session.page.url()),
    );
    return buildSuccessContent(mergedPayload, captchaScreenshot);
  }
  return buildSuccessContent(basePayload);
}

export async function handleSessionNavigate(input: SessionNavigateToolInput) {
  let session: SessionRecord | undefined;
  try {
    const currentSession = await getSession(input.sessionId);
    session = currentSession;
    return await runSessionExclusive(currentSession, async () => {
      const response = await navigateSession(currentSession, input.url, input.waitStrategy, input.timeout);
      const mode = input.outputMode ?? "text";
      const charLimit = input.maxChars ?? DEFAULT_MAX_CHARS;
      const payload = await runGuardedPageRead(
        currentSession.page,
        currentSession.requestGuard,
        () => buildBrowsePayload(currentSession.page, response, mode, charLimit, input.selector),
      );
      const basePayload = { sessionId: currentSession.id, expiresAt: sessionExpiresAt(currentSession), ...payload };
      if (input.captchaPolicy) {
        const { mergedPayload, captchaScreenshot } = await maybeDetectCaptcha(currentSession.page, response, basePayload, input.captchaPolicy, redactUrl(input.url));
        return buildSuccessContent(mergedPayload, captchaScreenshot);
      }
      return buildSuccessContent(basePayload);
    });
  } catch (error) {
    return buildToolError(`Failed to navigate session. Error: ${sessionSanitizedError(error, session, [input.url])}`);
  }
}

export async function handleSessionAction(input: SessionActionToolInput) {
  let session: SessionRecord | undefined;
  try {
    const currentSession = await getSession(input.sessionId);
    session = currentSession;
    return await runSessionExclusive(currentSession, async () => {
      const actionResult = await runSequenceAction(currentSession.page, input.action as SequenceAction, 0, currentSession.rawUrls, currentSession.secrets);
      await settleAndAssertSafe(currentSession.page, currentSession.requestGuard);
      const snapshot = await runGuardedPageRead(
        currentSession.page,
        currentSession.requestGuard,
        () => buildSnapshotPayload(
          currentSession.page,
          currentSession.lastNavigationResponse,
          input.maxChars ?? DEFAULT_MAX_CHARS,
          input.maxElements ?? DEFAULT_MAX_ELEMENTS,
          input.selector,
        ),
      );
      const basePayload = { sessionId: currentSession.id, expiresAt: sessionExpiresAt(currentSession), action: actionResult, snapshot };
      if (input.captchaPolicy) {
        const { mergedPayload, captchaScreenshot } = await maybeDetectCaptcha(currentSession.page, currentSession.lastNavigationResponse, basePayload, input.captchaPolicy, redactUrl(currentSession.page.url()));
        return buildSuccessContent(mergedPayload, captchaScreenshot);
      }
      return buildSuccessContent(basePayload);
    });
  } catch (error) {
    return buildToolError(`Failed to run session action. Error: ${sessionSanitizedError(error, session)}`);
  }
}

export async function handleSessionSnapshot(input: SessionSnapshotToolInput) {
  let session: SessionRecord | undefined;
  try {
    const currentSession = await getSession(input.sessionId);
    session = currentSession;
    return await runSessionExclusive(currentSession, async () => buildSessionSnapshotResult(currentSession, input));
  } catch (error) {
    return buildToolError(`Failed to snapshot session. Error: ${sessionSanitizedError(error, session)}`);
  }
}

export async function handleSessionResume(input: SessionResumeToolInput) {
  let session: SessionRecord | undefined;
  try {
    const currentSession = await getSession(input.sessionId);
    session = currentSession;
    return await runSessionExclusive(currentSession, async () => {
      if (input.waitStrategy) {
        await currentSession.page.waitForLoadState(input.waitStrategy, { timeout: input.timeout ?? DEFAULT_ACTION_TIMEOUT_MS });
        await settleAndAssertSafe(currentSession.page, currentSession.requestGuard);
      }
      return buildSessionSnapshotResult(currentSession, input);
    });
  } catch (error) {
    return buildToolError(`Failed to resume session. Error: ${sessionSanitizedError(error, session)}`);
  }
}

export async function handleSessionClose(input: SessionCloseToolInput) {
  const closed = await closeSession(input.sessionId, "requested");
  return buildSuccessContent({
    sessionId: input.sessionId,
    closed,
  });
}

export async function handleSessionNewTab(input: { sessionId: string; url?: string }) {
  const session = await getSession(input.sessionId);
  return runSessionExclusive(session, async () => {
    const newPage = await session.context.newPage();
    session.pages.push(newPage);
    session.currentPageIndex = session.pages.length - 1;
    session.page = newPage;

    if (input.url) {
      await newPage.goto(input.url, { waitUntil: "domcontentloaded" });
    }

    return buildSuccessContent({
      sessionId: session.id,
      tabIndex: session.currentPageIndex,
      totalTabs: session.pages.length,
      url: newPage.url(),
      title: await newPage.title(),
    });
  });
}

export async function handleSessionListTabs(input: { sessionId: string }) {
  const session = await getSession(input.sessionId);

  // 同步 context 中未追踪的页面（兜底，防止 context.on("page") 漏掉）
  const contextPages = session.context.pages();
  for (const cp of contextPages) {
    if (!session.pages.includes(cp)) {
      session.pages.push(cp);
    }
  }

  const tabs = await Promise.all(session.pages.map(async (p, i) => ({
    tabIndex: i,
    url: p.url(),
    title: await p.title(),
    active: i === session.currentPageIndex,
  })));

  return buildSuccessContent({
    sessionId: session.id,
    tabs,
    totalTabs: tabs.length,
    currentTab: session.currentPageIndex,
  });
}

export async function handleSessionSwitchTab(input: { sessionId: string; tabIndex: number }) {
  const session = await getSession(input.sessionId);
  if (input.tabIndex < 0 || input.tabIndex >= session.pages.length) {
    return buildToolError(`Invalid tab index ${input.tabIndex}. Total tabs: ${session.pages.length}`);
  }

  session.currentPageIndex = input.tabIndex;
  session.page = session.pages[input.tabIndex];

  return buildSuccessContent({
    sessionId: session.id,
    tabIndex: session.currentPageIndex,
    totalTabs: session.pages.length,
    url: session.page.url(),
    title: await session.page.title(),
  });
}
