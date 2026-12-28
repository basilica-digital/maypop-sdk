export interface ShellViewer {
  id: string;
  scopes?: string;
}

export interface SavedLaunch {
  appId: string;
  appName?: string;
  me: ShellViewer;
  scopes: string;
  previewMode?: string | null;
  contentCid: string;
}

export interface ShellSession {
  token: string;
  expiresIn: number;
  scopes: string;
  appId: string;
  appName?: string;
  previewMode?: string | null;
  me?: ShellViewer;
  signInRequired?: boolean;
  source?: "guest";
}

export type AccessAnswer =
  | { kind: "ok"; session: ShellSession }
  | { kind: "revoked" }
  | { kind: "transient" }
  | { kind: "native-bridge-timeout" };

export type ShellState =
  | { status: "opening" }
  | { status: "online"; session: ShellSession }
  | { status: "offline"; launch: SavedLaunch }
  | { status: "revoked" };

export function parseSavedLaunch(
  raw: unknown,
  appId: unknown,
): SavedLaunch | null {
  const saved = raw as Partial<SavedLaunch> | null | undefined;
  if (!saved || typeof saved.appId !== "string" || saved.appId !== appId)
    return null;
  const { appName, me, scopes, previewMode, contentCid } = saved;
  if (typeof me?.id !== "string" || !me.id) return null;
  if (typeof scopes !== "string") return null;
  if (typeof contentCid !== "string" || !contentCid) return null;
  return {
    appId: saved.appId,
    appName,
    me: { ...me },
    scopes,
    previewMode,
    contentCid,
  };
}

// INTENT(a refusal never opens or keeps a saved launch): only a missing or unreadable answer may stand on saved data.
export function shellStateAfter(
  state: ShellState,
  answer: AccessAnswer,
  launch: SavedLaunch | null,
): ShellState {
  if (state.status === "revoked") return state;
  switch (answer.kind) {
    case "revoked":
      return { status: "revoked" };
    case "ok":
      if (
        state.status === "offline" &&
        answer.session.appId !== state.launch.appId
      )
        return { status: "revoked" };
      return { status: "online", session: answer.session };
    case "transient":
      return state.status === "opening" && launch
        ? { status: "offline", launch }
        : state;
    case "native-bridge-timeout":
      return state;
  }
}

export function viewerMatchingScopes({ me, scopes }: ShellSession): {
  me?: ShellViewer;
} {
  return me && me.scopes === scopes ? { me } : {};
}

export function initFor(
  state: Extract<ShellState, { status: "online" | "offline" }>,
) {
  if (state.status === "offline") {
    const { me, scopes, previewMode } = state.launch;
    return {
      token: { token: "", expiresIn: 0, scopes },
      previewMode,
      me,
      offline: true,
    };
  }
  const { session } = state;
  const { token, expiresIn, scopes, previewMode, signInRequired } = session;
  return {
    token: { token, expiresIn, scopes },
    previewMode,
    ...viewerMatchingScopes(session),
    ...(signInRequired ? { signInRequired: true } : {}),
  };
}
