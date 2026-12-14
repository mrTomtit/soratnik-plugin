// Заглушка типов DeepSeek Harness: нужна только для `tsc` вне установки DSH.
// Настоящий Context живёт в @deepseek-ai/cordis и приходит от самого хоста.
// Заглушка намеренно сводит тип к any: плагин не вызывает методов хоста по имени
// за пределами трёх, объявленных в PluginApi интерфейсе внутри src/index.ts.
declare module '@deepseek-ai/cordis' {
  export type Context = any;
}
