import { definePlugin } from "../../../../src/plugins/sdk.js";

type Mode = "text" | "suppress";

interface FixtureOptions {
  mode: Mode;
  warnings: unknown;
}

export default definePlugin<FixtureOptions>({
  options: {
    parse(input) {
      const value =
        input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
      const mode = value.mode === "suppress" ? "suppress" : "text";
      return { mode, warnings: value.warnings };
    },
  },
  setup(context) {
    context.hooks.register({
      formatReply() {
        const warnings = context.config.warnings;
        if (context.config.mode === "suppress") {
          return { segments: [], suppress: true, warnings };
        }
        return { segments: [{ text: "degraded" }], warnings };
      },
    });
  },
});
