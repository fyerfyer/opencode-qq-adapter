import { definePlugin } from "../../../../src/plugins/sdk.js";

export default definePlugin({
  setup(context) {
    context.hooks.register({
      formatReply() {
        throw new Error("fixture formatReply failure");
      },
    });
  },
});
