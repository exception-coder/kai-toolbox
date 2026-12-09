## Why

同事需要从脚本和应用直接调用 Forge 已接入的引擎，并在后续请求中续接对话。

## What Changes

- 新增版本化 HTTP 接口，提供能力查询和多轮文本答复，按引擎开放 UTF-8 文件与图片输入。
- 直连私网默认放行，外网使用 IP 白名单。API 会话与 Forge 工作台开发会话使用独立身份与上下文。

## Capabilities

### Modified Capabilities

- `vibe-coding-capability-boundary`：在现有开发会话边界之外提供独立文本调用。
