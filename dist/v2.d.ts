type RetryError = {
    readonly type?: string;
    readonly message?: string;
    readonly status?: number;
};
type ModelRef = {
    readonly providerID: string;
    readonly id: string;
    readonly variant?: string;
};
type RetryEvent = {
    readonly sessionID: string;
    /** Model of the request that failed. Present on OpenCode v2 GA. */
    readonly model?: ModelRef;
    readonly error: RetryError;
    readonly attempt: number;
    decision: {
        retry: false;
    } | {
        retry: true;
        delay: number;
    };
};
type PromptEvent = {
    readonly sessionID: string;
    readonly prompt: {
        readonly text: string;
    };
};
type Registration = {
    readonly dispose: () => Promise<void> | void;
};
type V2Context = {
    readonly location: {
        readonly directory: string;
    };
    readonly session: {
        hook(name: "prompt", callback: (event: PromptEvent) => Promise<void> | void): Promise<Registration>;
        hook(name: "retry", callback: (event: RetryEvent) => Promise<void> | void): Promise<Registration>;
        prompt(input: {
            sessionID: string;
            text: string;
            resume: boolean;
        }): Promise<unknown>;
        switchModel?(input: {
            sessionID: string;
            model: ModelRef;
        }): Promise<unknown>;
        get?(input: {
            sessionID: string;
        }): Promise<{
            readonly model?: ModelRef;
        } | undefined>;
    };
    readonly event?: {
        subscribe(options?: {
            signal?: AbortSignal;
        }): AsyncIterable<SessionEvent>;
    };
};
type SessionEvent = {
    readonly type: string;
    readonly data?: {
        readonly sessionID?: string;
        readonly error?: RetryError;
    };
};
declare const _default: {
    id: string;
    setup(context: V2Context): Promise<(() => Promise<void>) | undefined>;
};
export default _default;
