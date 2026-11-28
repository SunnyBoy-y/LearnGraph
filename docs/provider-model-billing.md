# 渠道级模型计费

预算预检会按估算输入预留原币种金额，同时冻结该 Provider 实例、API 模型 ID 的候选价档。结算按实际总输入（含缓存读写）选档，并保留报价时间、实际价卡版本、结算时间和费用分项。旧版审批快照仍按原来的固定费率结算。按单明确返回的上游金额与币种优先于本地计算。

## 价卡绑定

1. Provider 实例的手工价优先。
2. `backend/app/services/pricing_catalog.py` 中 `official_price_entries()` 的本地规则仅应用于匹配的官方端点、模型和渠道。
3. 其余用现有 models.dev v1 的最近成功快照，按渠道和 API 模型 ID 精确匹配。同一模型通过转发端点调用，不继承模型厂商直连的费率。自定义网关可以明确配置其自身 `pricing_provider_key`，或使用手工价。币种不一致或渠道有歧义时不合并价卡。

百炼北京端点匹配 `alibaba-cn`，国际端点匹配 `alibaba`；旧 `qwen` 目录绑定按实际端点解析。DeepSeek 官方 `deepseek-flash` 和百炼北京的 `deepseek-v4.1-flash` / `deepseek-v4.1-flash-1017` 各自独立计价。峰谷暂以预检时点判定；目前没有供应商账单证实其跨时段定价时点。

DeepSeek 官方工作日峰时需要中国法定节假日数据。对已人工核对的年份，在 Provider `capabilities` 中填 `billing_holiday_calendar_years`（整数年份数组），并在 `billing_holidays` 填对应的北京时间日期（`YYYY-MM-DD`）。未配置对应年份时，落在候选峰时的调用保持未定价；显然属于闲时的调用不受影响。

## 缓存与缺失数据

- OpenAI Responses 的本地价卡支持 GPT-5.6 Sol 的 30 分钟、12 小时写入分项。Claude Messages 支持 Sonnet 4.6、Haiku 5.5、Opus 5.5 的 5 分钟、1 小时写入分项；缓存读用型号对应的费率。费用使用当次响应中实际返回的用量，不按两次请求的间隔猜测命中。
- 缓存写入总量与 TTL（缓存保留时长）分项不重复收费；分项冲突，或实际消耗了没有费率的项目时，金额保持未知。手工价可以在 `conditions.cache_write_per_million_by_ttl` 配置写入分项价格（原币种／百万 tokens）。
- Gemini 沿用兼容接口返回的缓存读用量；缓存存储没有接入，不能据此得到完整的存储账单。

本地规则使用仓库内已有数据和本次提供的费率条件。新增字段、价卡生效时点和峰谷时点未用真实供应商响应或账单校验。未新增 models.dev v2、LiteLLM 或 wakamex/model-prices 的在线读取。
