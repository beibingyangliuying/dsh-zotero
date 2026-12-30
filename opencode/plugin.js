// The OpenCode V2 server part: the same one `zotero` tool, registered through the V2 tool API.
//
// WHAT THIS FILE IS
//
// The platform adapter for OpenCode, the counterpart of `plugin.js` (DSH). The V2 contract is a
// default export carrying `id` and `setup(ctx)`; tools are registered through
// `ctx.tool.transform(editor => editor.add(...))`, and the tool executor receives `context.signal`,
// which is OpenCode's cancellation for this call. Everything the two platforms share - the catalog,
// the white list, the run, the output shaping - is `core/channel-core.mjs`, one directory up.
//
// WHY NO `@opencode/plugin` IMPORT
//
// `Plugin.define` is the identity function over `{ id, setup }`, and the V2 loader reads those two
// fields from the default export. Taking a hard dependency on `@opencode/plugin` would pull the
// OpenCode runtime tree into every DSH install of this package (which never loads it), so the
// default export is written as the plain object `define` would return. The tool shapes below are
// the V2 ones (`input` as a JSON schema, `execute(input, context)`, `{ content }` results) - not
// the V1 `@opencode-ai/plugin` shapes.
//
// PERMISSIONS AND CANCELLATION
//
// A call that may change the library (`--write` or `--wait` in the args) is put through
// `ctx.permission.assert` before it runs, with the action `zotero-write`: an owner who wants writes
// gated or denied configures a rule for that action; with no rule the call proceeds, which is the
// same behaviour the DSH side has. A denial rejects with a `Tool.Error` carrying the reason, and is
// left to propagate - the model sees it and continues, and nothing extra is written.
//
// The program's own cancellation is `context.signal`, handed to the shared runner: when the user
// stops the call the child is stopped, and a stopped WRITE is reported as exit 3 - "it may have
// landed, read the record before running it again" - so nothing is blindly retried.
import { TOOL_DESCRIPTION, TOOL_INPUT_SCHEMA, executeToolCall, isWriteCall } from '../core/channel-core.mjs'

export default {
  id: 'dsh-zotero',

  /**
   * @param {object} ctx The V2 plugin context: `ctx.tool` registers the tool, `ctx.permission`
   *   gates writes through the session's rules.
   */
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'zotero',
        description: TOOL_DESCRIPTION,
        input: TOOL_INPUT_SCHEMA,
        execute: async (input, context) => {
          const args = Array.isArray(input?.args) ? input.args : []
          if (isWriteCall(args)) {
            await ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: 'tool', messageID: context.messageID, id: context.id },
              action: 'zotero-write',
              resources: [`zotero:${input?.program ?? ''}`, ...args],
              save: [`zotero:${input?.program ?? ''}`],
            })
          }
          const result = await executeToolCall(input ?? {}, { signal: context.signal })
          return { content: result.text }
        },
      })
    })
  },
}