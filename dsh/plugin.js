// The one tool this package publishes on DSH: a door to the sixteen channel programs it ships.
//
// WHAT THIS FILE IS
//
// The platform adapter for DSH. Everything that is not about DSH - the catalog, the program white
// list, the argument passing, the run, the output shaping, the Node lookup - lives in
// `core/channel-core.mjs`, shared with the OpenCode adapter in `opencode/plugin.js`. What is left here
// is exactly the DSH half: the registration row (`name`, `inject`, `apply`), the tool shape the DSH
// registry validates (`parameters`, `output.render`), and the one line that maps a DSH call into
// the shared `executeToolCall`, handing it the kernel's cancellation signal.
//
// WHY A TOOL AND NOT A SKILL
//
// The programs are command-line programs, so a session can reach them through the shell. What a shell
// cannot do is TELL an agent they exist: nothing in a bare profile mentions this package, and until an
// agent knows a program's name it will not run it. A skill would solve that with a description that
// loads with every request anyway; a single tool does it with one schema that also runs the program, so
// the "discover then use" step is one call rather than a shell command the agent has to compose.
//
// WHAT IT DOES NOT DO
//
// It does not mount the library, does not keep state, and does not interpret a program's output. It
// spawns one program, returns what the program printed, and lets the agent read it - the programs own
// their own refusals and their own exit-code meanings.
import { TOOL_DESCRIPTION, TOOL_INPUT_SCHEMA, executeToolCall } from '../core/channel-core.mjs'

export const name = 'dsh-zotero'

/** The tool registry this row contributes to. */
export const inject = ['tools']

// The shared surface DSH consumers and the self-tests read from this entry point.
export { catalogText, clip, formatRun, programNames } from '../core/channel-core.mjs'

export function apply(ctx) {
  ctx.tools.register({
    name: 'zotero',
    description: TOOL_DESCRIPTION,
    parameters: TOOL_INPUT_SCHEMA,
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      // The DSH kernel is Node, so the shared resolver answers with `process.execPath` without a
      // probe; the signal is the kernel's own cancellation, passed through untouched.
      return executeToolCall(args ?? {}, { signal: exec?.signal })
    },
  })
}