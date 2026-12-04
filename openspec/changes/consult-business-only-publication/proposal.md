## Why

业务咨询使用源码和只读数据库核对业务规则。普通入口的回答和引用应服务于业务办理，ITCS 已接入的接口继续遵循现有合同。

## What Changes

- 普通入口发布业务结论、操作步骤和业务条件。工具原始输出仅供模型查证。
- 普通咨询在轮次成功后发布正文，历史和外部结果同样应用输出规则。
- ITCS 由服务端认证的应用标识识别，保持现有请求、续接和结果规则。

## Capabilities

### New Capabilities

- `consult-business-only-publication`：定义普通业务咨询的输出和 ITCS 例外。

### Modified Capabilities

## Impact

影响业务咨询网页、客户端、分析结果投影及生成文档。数据库和源码读取权限沿用现有边界。
