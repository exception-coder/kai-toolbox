## Why

用户在 Vibe Coding 中更新飞书文档后，需要留在会话里查看云端正文和本地阅读稿。现有工作目录依附单个会话，飞书助手的发布流程无法作为常驻浏览入口。

## What Changes

- 在工作区工具中提供「飞书文档」入口，按需展开云端文件夹和本地阅读稿目录。
- 复用现有飞书连接读取云端文档块，在会话内显示只读 Markdown 正文。
- 使用 Forge 角色权限授权查看既有飞书连接和指定本地阅读稿目录。超级管理员默认可查看。

## Capabilities

### New Capabilities

- `vibe-feishu-library`：在 Vibe Coding 内浏览飞书文档与本地阅读稿。
