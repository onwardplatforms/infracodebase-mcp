import { answersAreCurrent } from "./sign-in.js";

/**
 * The enterprise and workspace this session works in, as get_workspace_context
 * resolved them for the repository (spec 3.3). Grouped tools fill in IDs the
 * agent leaves out from here, and name both in `acted_on`.
 */
export type Named = { id: string; name: string; slug?: string };

export const session: { enterprise?: Named; workspace?: Named } = {};

export function rememberContext(context: { enterprise?: Named; workspace?: Named }) {
  // A late answer for the previous account must not reach calls made under the new one.
  if (!answersAreCurrent()) return;
  if (context.enterprise) session.enterprise = context.enterprise;
  if (context.workspace) session.workspace = context.workspace;
}

export function forgetContext() {
  delete session.enterprise;
  delete session.workspace;
}
