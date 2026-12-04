import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/",
      "**/dist/",
      // client-bridge 的 helper 和两个插件测试用到的模块由 TypeScript 生成，不按源码检查
      "plugins/client-bridge/bin/client-helper.cjs",
      "plugins/client-bridge/test/.build/",
      "plugins/context-headroom/test/.build/",
      "plugins/ssh-agent-bridge/test/.build/",
      "plugins/ssh-agent-bridge/test/.cross/",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    ...reactHooks.configs.flat.recommended,
  },
  {
    // 插件里的 .cjs helper 和 .mjs 构建脚本直接跑在 Node 里，不经过 TypeScript 编译
    files: ["**/*.cjs", "**/*.mjs"],
    languageOptions: {
      globals: {
        AbortController: "readonly",
        Buffer: "readonly",
        clearInterval: "readonly",
        clearTimeout: "readonly",
        console: "readonly",
        process: "readonly",
        require: "readonly",
        setInterval: "readonly",
        setTimeout: "readonly",
        URL: "readonly",
      },
    },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
);
