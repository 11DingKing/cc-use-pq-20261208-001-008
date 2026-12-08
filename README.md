# 廊道信报

廊道值守台向沿线信息屏发布改道、入口关闭和清屏通知。值守台按片区授权签发人，为每台屏生成独立签名包。屏端验证后更新公告并签发收据。两端各有独立的 SQLite 数据库，可通过文件交换信息。随附演练使用临时密钥和合成站点。

## 运行

使用 Node.js 22.23.4。程序使用内置 SQLite、Ed25519 和 Node 测试运行器。执行 `npm test` 运行测试，`npm run build` 检查源码语法，`npm run acceptance` 进行双屏演练。运行 `node src/cli.js --help` 可查看完整参数。命令成功时向标准输出写 JSON。业务错误向标准错误写 JSON，并返回非零退出码。批次存在独立失败时，成功项仍可办理，结果中列出失败项和稳定错误码。

## 值守台与信息屏

1. 为每个签发方和屏端身份用 `key-create` 创建密钥目录。将其公钥登记到路网名册。名册的 `segments` 包含片区及所属站点，每个站点包含 `id`、`publicKey`。名册的 `issuers` 包含签发人的 `id`、`publicKey` 及有权签发的片区标识列表 `segments`。一个站点只归属一个片区，不同身份使用不同密钥。
2. 用 `control-init` 安装名册。为每台屏用 `panel-profile` 导出配置，通过可信的线下交接渠道送达，再用 `panel-init` 安装。两端允许重复安装内容相同的配置，拒绝覆盖不一致的配置。公钥文件及配置可交接。私钥由身份所属机器保管，SQLite 不存储私钥。
3. 用 `notice-publish` 签发公告或清屏通知。单站或整个片区均可为受众。首次发布固定主题、签发人和受众。每次都携带一个新的 `requestId`。同一请求标识与相同内容重试会返回原版次，内容变化则报告冲突。每版公告、各站签名包和请求记录共同提交。
4. 用 `station-pending` 领取指定站点仍在有效期内且尚未收到收据的包。返回中的 `next` 可继续翻页。重连或重取时可从起点重新领取，确保游标以前仍未确认的包有机会再次交付。使用 `panel-page` 接收整页，或用 `panel-receive` 接收单包。
5. 把屏端生成的收据传回值守台，用 `receipt-import` 或 `receipts-import` 归账。整页回传时使用屏端输出的 `receipts` 对象。中途丢失回执时，可重复投递同一有效签名包，或用 `panel-export-receipts` 从本机观察记录按时间及游标导出已有收据。该导出顺序是设备观察顺序。 `panel-history` 则按公告版本查询。可通过 `panel-observation` 查看本机留存的单份原签名包和收据。
6. 通过 `notice-status` 查某版每站的确认状态，用 `station-status` 查看每个主题的目标版本和最后一份实际应用确认。 `control-backlog` 汇总各站的最新未确认主题，仍可领取的清屏优先。 `panel-display` 查询屏当前主题和可展示内容。 `evidence-export` 和 `evidence-verify` 用于离线核对单份证据。 `control-audit` 对照名册与版本检查投递数量、签名凭证及当前投影。

## 公告与时效

发布文件的必要字段如下。标识使用小写字母、数字和连字符，必须以字母开头。格式中的时间为 UTC 毫秒。 `show` 携带标题、正文与 `information`、`caution` 或 `closure`。 `clear` 使用 `null` 正文。

```json
{
  "requestId": "ridge-december-opening",
  "issuer": "road-desk",
  "audience": {"kind": "segment", "id": "ridge"},
  "topic": "ridge-detour",
  "issuedAt": "2026-12-08T09:00:00.000Z",
  "expiresAt": "2026-12-08T09:55:00.000Z",
  "action": "show",
  "notice": {"heading": "北门施工", "message": "请经村口步道绕行。", "severity": "caution"}
}
```

有效期左闭右开，最长七天。屏端可跳过缺失版本接收较新公告。旧包之后到达且仍在有效期内时，屏会签发 `superseded` 收据，并引用所保留的新包。较旧内容不会取代当前前沿。清屏通知的可领取时间至少覆盖该主题此前仍有效的公告，避免清屏已无法排队时旧包仍可首次应用。更新公告到期后停止展示。屏端保留当前序号及历史收据，时间回跳时拒绝使用倒退时间办理新观察或生成当前视图。
第一份已保存的观察决定对应包的收据。重收原包可以恢复这份收据，即使公告已经过期。控制端按签名的观察时刻校验是否在有效窗口内，按归账时刻决定值守台何时能展示这条确认。 `applied` 表示该包曾成为屏端前沿，持续展示情况还需查询屏端或核对最后确认的前沿。 `superseded` 说明该包未成为前沿。仅有它不能把所引用的新包算作已确认应用。未取得确认且超过领取窗口的站点状态为 `expired`。

## 留存清理与接续办理

值守台与屏端的签名公告、原始收据长期留存。站点运行一段时间后，值守员按值守周期缩减**在线传输材料**（`station-pending` 可领取的逐站签名包），同时把清理对象快照入归档，不删除发布版次、收据台账与证据核验能力。

1. 用 `retention-run` 执行一次留存操作。截止时刻用 `--before <UTC毫秒>` 显式指定，或用 `--retention-days <天数>`（配合 `--now`）按签发时刻折算 `cutoff = now - 天数`。可用 `--station`、`--segment`、`--topic` 限定范围，`--dry-run true` 只预览不落库。凡 `releases.issued_at <= cutoff` 且尚未归档的逐站材料都会被归档：完整签名包、搬运标记和已有原始收据一并写入 `delivery_archive`，`deliveries` 行保留并打上 `archived_at/archive_run` 标记，随后不再出现在 `station-pending` 与待办队列中。长期离线、从未返回确认的屏无需等待，其超期材料同样归档；有原应用收据的历史处置随归档快照保留。每次运行在 `retention_runs` 留下 `retention-001` 形式的运行编号与计数，重复执行同一截止时刻不会重复归档。`retention-runs` 列出全部留存操作。
2. 用 `retention-review`（别名 `retention-status`）核查传输材料，每条材料给出 `state` 四种分类：`archived` 已归档（附 `runId/archivedAt/cutoff` 与原收据结果）、`pending` 仍待确认（已进入过搬运页但收据未归账）、`never_sent` 从未发出（已生成逐站包但从未被 `station-pending` 领取）、`confirmed` 已有收据归账。`summary` 给出各分类计数，`--state` 可按分类过滤。归档前后 `evidence-export`/`evidence-verify` 仍可凭原信封与原收据离线复核；`control-audit` 继续对照名册、版次与签名凭证。
3. 屏端重连时不要重新领取被清理的历史：值守台对每台屏运行 `station-alignment --station <id>`，导出**对齐包**——每个主题只带当前最新前沿的一份签发信封（可见公告为 `show`、已撤下主题为 `clear`），并标注该前沿是否已随某次留存归档。对齐包外层的 `runId/cutoff/archived` 只承担搬运与溯源，每份 `envelope` 仍由签发人签名约束。
4. 屏端用 `panel-align --input <对齐包> --key <本站私钥> --now <时刻>` 办理接续：逐份核验收件人、片区、签发人签名与指纹，按持久化前沿比较版本——更新的对齐前沿接管 `heads`（过期清屏包也可经对齐落位，因为对齐是状态核对而非首次投递），同版本同摘要幂等，本地更新的前沿不被旧快照降级；每次对齐写入 `alignment_checkpoints` 与 `topic_watermarks` 水位线，重复提交同一对齐包返回 `replayed: true`。`panel-alignments` 可查看本机历次对齐与各主题接续动作。
5. 对齐之后，搬运点残留的旧版包晚到也不能改变显示：低于对齐水位的旧包按既有规则签发 `superseded` 收据并引用当前前沿（若已超出有效窗口则由 `panel-page` 隔离为 `outside_validity`），`heads` 与 `panel-display` 保持不变；已清屏主题持续 `cleared` 停显，仍在有效期的可见公告恢复 `visible` 内容。清理之后的新发布仍走 `notice-publish` → `station-pending` → `panel-page/panel-receive` → `receipts-import` 原流程。
6. `scripts/retention-acceptance.js` 用公开 CLI 演练连续两次留存：alpha 在第一次清理后经对齐恢复（清屏主题停显、滨河公告恢复），随后再次断开；第二次留存归档期间发布的冬季公告，alpha 重连后经第二次对齐接续；搬运点旧整页两次晚到均被隔离或判为取代，最终新发布的春季巡检正常签收归账。运行 `npm run acceptance:retention` 可复现；`tests/retention.test.js` 覆盖归档幂等、三分类、证据复核、两次留存与断连重连接续。

## 协议与数据归属

- `src/wire` 定义签名公告、站点回执和批量交换的格式。签名输入包括用途前缀和递归排序对象键的 UTF-8 JSON。Ed25519 公钥使用规范 Base64 SPKI，包指纹为带签名的完整规范 JSON 的 SHA-256。值守台收到收据时按原站点、主题、序号和包指纹匹配投递记录。接收和确认使用独立的签名用途。
- `src/control` 负责站点与签发人的片区规则、发布版次、逐站投递、收据归账与审计。查询状态保留签收的历史事实，并暴露当前目标版本与最后确认版本之间的差异。
- `src/panel` 负责本地信任和主题前沿。签名回执与主题状态在同一次设备事务中提交。设备重启后继续按持久化前沿和时钟办理。
- 交换页的游标和回执批次的外层字段只承担搬运用途。签名通过包内字段约束每份凭证，独立核验也需要可信名册。归账时刻来自值守台本机，证据核验返回的是签发和设备观察的凭证结果。
- 目录使用受信的磁盘，密钥目录、数据库和时钟由操作系统保护。通信搬运方能看到公告内容和收件信息，应用层签名提供完整性和来源验证。报道中的地点、实际信息屏或公路网络均无需联网。

`tests/control.test.js` 覆盖授权、生命周期、扇出回滚和队列。 `tests/panel.test.js` 覆盖篡改、乱序、重放、恢复与时钟。 `tests/exchange.test.js` 从发布到实际屏端、签收、审计核对同一状态变化。 `tests/operations.test.js` 运行多进程发布及断线补传。 `tests/retention.test.js` 覆盖留存归档、三分类核查、对齐接续与连续两次清理的断连重连。验收演练使用公开 CLI，包含临时密钥初始化、站点分页领取、篡改隔离、清屏与收据复验；`npm run acceptance:retention` 额外演练两次留存间的恢复、再断开与重连接续。
