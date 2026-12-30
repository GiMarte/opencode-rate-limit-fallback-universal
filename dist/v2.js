import { loadConfig } from "./src/utils/config.js";
const MAX_BACKOFF_MS = 60 * 60 * 1000;
/** Delay before retrying on a freshly selected fallback model. */
const SWITCH_DELAY_MS = 1000;
const RETRYABLE_ERROR_PATTERNS = [
    /\b429\b/i,
    /rate[\s_-]*limit/i,
    /too many requests/i,
    /quota/i,
    /usage limit/i,
    /resource[\s_-]*exhausted/i,
    /try again later/i,
    // Transient upstream failures that OpenCode classifies as ProviderInternal
    // (for example "Error from provider (Console Go): Upstream request failed:
    // Endpoint is unavailable."). These clear on their own, so wait them out
    // instead of letting the turn stop once OpenCode's own retry budget runs out.
    /endpoint is unavailable/i,
    /upstream request failed/i,
];
function isRetryableError(value) {
    if (!value || typeof value !== "object")
        return false;
    const error = value;
    if (error.status === 429)
        return true;
    const text = `${error.type ?? ""} ${error.message ?? ""}`;
    return RETRYABLE_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

// Credential activation is integration-wide, never session-local.
// Share cooldowns and serialize activation between plugin instances in this runtime.
const accountCooldowns = new Map();
let rotationInProgress = false;
function isQuotaError(error) {
    if (!error || typeof error !== "object") return false;
    const status = Number(error.status ?? error.statusCode);
    if ([401, 403, 400, 404].includes(status)) return false;
    if (status === 429) return true;
    return /\b429\b|rate[\s_-]*limit|too many requests|quota|usage[\s_-]*limit|resource[\s_-]*exhausted|insufficient[\s_-]*quota/i
        .test(`${error.type ?? ""} ${error.message ?? ""}`);
}
function accountIDs(config, integrationID) {
    const ids = config?.integrations && Object.hasOwn(config.integrations, integrationID)
        ? config.integrations[integrationID] : undefined;
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === "string" && id.length > 0))] : [];
}
function nativeAccount(c) {
    return c?.type === "credential" && ["oauth", "key"].includes(c.method);
}
function accountKey(integrationID, c) {
    return JSON.stringify([integrationID, c.id]);
}
function accountIdentityKey(integrationID, c) {
    const identity = c.experimental?.identity;
    return typeof identity === "string" && identity ? JSON.stringify([integrationID, "identity", identity]) : undefined;
}
function coolAccount(integrationID, c, until) {
    accountCooldowns.set(accountKey(integrationID, c), until);
    const identity = accountIdentityKey(integrationID, c);
    if (identity) accountCooldowns.set(identity, until);
}
function isCooling(integrationID, c, now) {
    return (accountCooldowns.get(accountKey(integrationID, c)) ?? 0) > now ||
        (accountCooldowns.get(accountIdentityKey(integrationID, c)) ?? 0) > now;
}
// Paginate without directory/project filtering. Fail closed if the service does
// not return a complete readable listing. This is a conservative check, not an
// atomic lock on other clients or a guarantee against external activity.
async function noOtherBusySessions(context, sessionID) {
    if (!context.session.list) return false;
    let cursor;
    const seen = new Set();
    let foundSelf = false;
    for (let page = 0; page < 50; page++) {
        const response = await context.session.list({ limit: 100, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(response?.data) || !response.cursor) return false;
        for (const session of response.data) {
            if (session?.id === sessionID) { foundSelf = true; continue; }
            if (!session?.id || !session.time) return false;
            const { busy, idle } = session.time;
            if (busy != null && (!Number.isFinite(busy) || !Number.isFinite(idle) || busy >= idle)) return false;
        }
        cursor = response.cursor.next;
        if (cursor == null) return foundSelf;
        if (typeof cursor !== "string" || seen.has(cursor)) return false;
        seen.add(cursor);
    }
    return false;
}
async function rotateAccount(context, config, sessionID, model, error, observed) {
    if (config?.enabled !== true || !model || !isQuotaError(error) || rotationInProgress)
        return false;
    if (!context.provider?.get || !context.integration?.get || !context.integration?.connection?.active || !context.credential?.activate)
        return false;
    rotationInProgress = true;
    try {
        const provider = (await context.provider.get({providerID:model.providerID}))?.data;
        const integrationID = provider?.integrationID;
        if (typeof integrationID !== "string") return false;
        const ids = accountIDs(config, integrationID);
        if (ids.length < 2) return false;
        const active = await context.integration.connection.active(integrationID);
        if (!nativeAccount(active) || !ids.includes(active.id)) return false;
        // A step from a different account may have failed after a manual switch.
        // Do not attribute its quota to the newly selected account.
        if (observed && sameIdentity(observed.model, model) && observed.credentialID !== active.id) return false;
        const info = (await context.integration.get({integrationID}))?.data;
        if (!Array.isArray(info?.connections)) return false;
        const now = Date.now();
        for (const [k,v] of accountCooldowns) if (v <= now) accountCooldowns.delete(k);
        const cooldown = Number.isFinite(config.cooldownMs) ? Math.max(60000, config.cooldownMs) : 1800000;
        coolAccount(integrationID, active, now + cooldown);
        const next = ids.map(id => info.connections.find(c => c.id === id))
            .find(c => nativeAccount(c) && c.id !== active.id && c.method === active.method &&
                !c.status && !isCooling(integrationID, c, now));
        if (!next || !(await noOtherBusySessions(context, sessionID))) return false;
        // Check the active connection again immediately before switching.
        const latest = await context.integration.connection.active(integrationID);
        if (latest?.id !== active.id || latest?.type !== "credential") return false;
        await context.credential.activate({credentialID: next.id});
        const confirmed = await context.integration.connection.active(integrationID);
        return confirmed?.type === "credential" && confirmed.id === next.id;
    } catch {
        // Missing API/connection, concurrent activity or failed activation:
        // return to the existing model fallback rather than handling secrets.
        return false;
    } finally {
        rotationInProgress = false;
    }
}

function effectiveCooldown(cooldownMs) {
    return Math.max(1000, cooldownMs ?? 60000);
}
function exponentialDelay(baseDelayMs, failureCount) {
    const exponent = Math.min(Math.max(0, failureCount - 1), 52);
    return Math.min(Math.max(MAX_BACKOFF_MS, baseDelayMs), baseDelayMs * 2 ** exponent);
}
function sameIdentity(a, b) {
    return a != null && b != null && a.providerID === b.providerID && a.id === b.id;
}
// Use identity for chain traversal and exact variant for manual-override detection.
function sameModel(a, b) {
    return sameIdentity(a, b) && (a.variant ?? "default") === (b.variant ?? "default");
}
function toModelRef(model) {
    const ref = { providerID: model.providerID, id: model.modelID };
    if (typeof model.variant === "string" && model.variant.trim() && model.variant !== "default")
        ref.variant = model.variant.trim();
    return ref;
}
/**
 * The models a session walks through on consecutive failures: its own model,
 * then the configured fallbacks listed after it. A model that is not in
 * `fallbackModels` has no fallbacks: it is retried after a cooldown when
 * otherModels is "wait" (or in "wait" mode), and otherwise never gets here.
 */
function chainFor(model, fallbacks, otherModels) {
    if (model === undefined)
        return [];
    if (otherModels === "fallback") {
        const chain = [model];
        for (const candidate of fallbacks) {
            if (!chain.some(m => sameIdentity(m, candidate))) chain.push(candidate);
        }
        return chain;
    }
    const index = fallbacks.findIndex((candidate) => sameIdentity(candidate, model));
    if (index < 0)
        return [model];
    const chain = [model];
    for (const candidate of fallbacks.slice(index + 1)) {
        if (!chain.some(m => sameIdentity(m, candidate))) chain.push(candidate);
    }
    return chain;
}
export default {
    id: "opencode-rate-limit-fallback",
    async setup(context) {
        const { config } = loadConfig(context.location.directory, context.location.directory);
        if (!config.enabled)
            return;
        // "wait" never switches models; the other modes walk the fallback chain
        // first and only then decide between waiting ("cycle", "retry-last") and
        // giving up ("stop"). A session whose model is not in the chain is left
        // to OpenCode unless otherModels is "wait".
        const mode = config.fallbackMode;
        const otherModels = config.otherModels ?? "ignore";
        const fallbacks = mode === "wait" ? [] : (config.fallbackModels ?? [])
            .filter((model) => typeof model?.providerID === "string" && typeof model?.modelID === "string")
            .map(toModelRef);
        if (mode !== "wait" && fallbacks.length === 0 && otherModels !== "wait" && config.accountRotation?.enabled !== true)
            return;
        const handles = (model) => mode === "wait" || otherModels === "wait" || (otherModels === "fallback" && model !== undefined && fallbacks.length > 0) || fallbacks.some((candidate) => sameIdentity(candidate, model));
        const cooldownMs = effectiveCooldown(config.cooldownMs);
        const resumeTimers = new Map();
        const streaks = new Map();
        const observedAccounts = new Map();
        const cancelResume = (sessionID) => {
            const previous = resumeTimers.get(sessionID);
            if (previous) {
                clearTimeout(previous);
                resumeTimers.delete(sessionID);
            }
        };
        const scheduleResume = (sessionID, delay) => {
            cancelResume(sessionID);
            const timer = setTimeout(() => {
                resumeTimers.delete(sessionID);
                void context.session.prompt({ sessionID, text: "", resume: true }).catch(() => {
                    // A deleted or otherwise unavailable session must not keep retrying.
                });
            }, delay);
            resumeTimers.set(sessionID, timer);
        };
        const switchModel = async (sessionID, model) => {
            if (!context.session.switchModel)
                return false;
            try {
                await context.session.switchModel({ sessionID, model });
                return true;
            }
            catch {
                return false;
            }
        };
        const currentModel = async (sessionID) => {
            try {
                return context.session.get ? (await context.session.get({ sessionID }))?.model : undefined;
            }
            catch {
                return undefined;
            }
        };
        // Put the session back on its own model, unless someone picked another
        // model since this plugin switched it.
        const restoreModel = async (sessionID, streak) => {
            if (streak.selected === undefined || streak.original === undefined)
                return;
            if (sameModel(streak.selected, streak.original))
                return;
            const current = await currentModel(sessionID);
            if (current !== undefined && !sameModel(current, streak.selected))
                return;
            await switchModel(sessionID, streak.original);
        };
        // `failed` just failed with a retryable error: select the model for the
        // next try and say when it is due.
        const decide = async (sessionID, failed, error) => {
            let streak = streaks.get(sessionID);
            let position = streak?.chain.findIndex((model) => sameIdentity(model, failed)) ?? -1;
            if (!streak || (failed !== undefined && position < 0)) {
                // First failure, or the model was changed by someone else mid-streak:
                // start over from the model that just failed.
                streak = { original: failed, chain: chainFor(failed, fallbacks, otherModels), passes: streak?.passes ?? 0 };
                streaks.set(sessionID, streak);
                position = 0;
            }
            if (await rotateAccount(context, config.accountRotation, sessionID, failed, error, observedAccounts.get(sessionID))) {
                observedAccounts.delete(sessionID);
                return { retry: true, delay: SWITCH_DELAY_MS };
            }
            if (!handles(failed)) return undefined;
            let next;
            let delay = SWITCH_DELAY_MS;
            // Do not get stuck on an unavailable model or outdated variant.
            for (const candidate of streak.chain.slice(position + 1)) {
                if (await switchModel(sessionID, candidate)) { next = candidate; break; }
            }
            if (next === undefined) {
                // Every model in the chain failed on this pass (or switching is not possible).
                if (mode === "stop" && streak.chain.length > 1)
                    return { retry: false };
                streak.passes += 1;
                delay = exponentialDelay(cooldownMs, streak.passes);
                const first = streak.chain[0];
                if (mode !== "retry-last" && first !== undefined && !sameIdentity(first, failed)) {
                    if (await switchModel(sessionID, first))
                        next = first;
                }
            }
            if (next !== undefined) {
                // Capture the server's resolved variant (including its default).
                const actual = await currentModel(sessionID);
                streak.selected = sameIdentity(actual, next) ? actual : next;
            }
            return { retry: true, delay };
        };
        const promptRegistration = await context.session.hook("prompt", async (event) => {
            // A real user prompt starts a fresh backoff sequence on the session's own
            // model. The empty prompt used to resume a failed turn must preserve the
            // streak.
            if (event.prompt.text.trim().length === 0)
                return;
            cancelResume(event.sessionID);
            const streak = streaks.get(event.sessionID);
            streaks.delete(event.sessionID);
            observedAccounts.delete(event.sessionID);
            if (streak)
                await restoreModel(event.sessionID, streak);
        });
        const retryRegistration = await context.session.hook("retry", async (event) => {
            if ((!isRetryableError(event.error) && !isQuotaError(event.error)) || (!handles(event.model) && config.accountRotation?.enabled !== true))
                return;
            cancelResume(event.sessionID);
            const decision = await decide(event.sessionID, event.model, event.error);
            if (decision) event.decision = decision;
        });
        // OpenCode has its own ceiling on retries and fails the turn once it is
        // reached, even when this plugin asked for another try. Such a turn is
        // resumed when the next try is due. An interrupted turn stays stopped.
        const abort = new AbortController();
        const onEvent = async (event) => {
            const sessionID = event.data?.sessionID;
            if (typeof sessionID !== "string")
                return;
            if (event.type === "session.step.started") {
                if (typeof event.data.credentialID === "string") observedAccounts.set(sessionID, {model:event.data.model, credentialID:event.data.credentialID});
                else observedAccounts.delete(sessionID);
                return;
            }
            if (event.type === "session.deleted") {
                observedAccounts.delete(sessionID);
                cancelResume(sessionID);
                streaks.delete(sessionID);
                return;
            }
            if (event.type !== "session.execution.failed")
                return;
            const streak = streaks.get(sessionID);
            if (!streak || !isRetryableError(event.data?.error))
                return;
            const failed = (await currentModel(sessionID)) ?? streak.selected ?? streak.original;
            if (!handles(failed) && config.accountRotation?.enabled !== true)
                return;
            const decision = await decide(sessionID, failed, event.data.error);
            if (decision?.retry)
                scheduleResume(sessionID, decision.delay);
        };
        const watch = async (events) => {
            while (!abort.signal.aborted) {
                try {
                    for await (const event of events.subscribe({ signal: abort.signal })) {
                        void onEvent(event).catch(() => { });
                    }
                }
                catch {
                    // The stream broke; subscribe again below.
                }
                if (!abort.signal.aborted)
                    await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        };
        if (context.event)
            void watch(context.event);
        return async () => {
            abort.abort();
            await promptRegistration.dispose();
            await retryRegistration.dispose();
            for (const timer of resumeTimers.values())
                clearTimeout(timer);
            resumeTimers.clear();
            streaks.clear();
            observedAccounts.clear();
        };
    },
};
