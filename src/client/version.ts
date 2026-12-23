/**
 * 客户端构建时注入的插件版本。
 *
 * `scripts/build-client.mjs` 会把 `package.json` 的 version 以字面量塞进
 * `__PLUGIN_VERSION__`；这里统一导出，避免各页面各写一份 declare。
 */
declare const __PLUGIN_VERSION__: string

export const PLUGIN_VERSION = typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : 'dev'
