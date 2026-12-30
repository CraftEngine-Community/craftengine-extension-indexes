# CraftEngine 扩展索引

[English](README.md) · **简体中文**

这里收录社区制作的插件、资源包、CraftEngine 包（CE 包）和第三方工具，项目通过审核后会展示在 Wiki 的「社区扩展」页

## 申请收录

先[查找已有申请](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues)，已提交的项目请在原帖补充信息，新项目任选一种方式申请

**通过 GitHub Topics 申请**

1. 打开公开仓库首页，点击 **About** 旁的齿轮
2. 在 **Topics** 添加 `craftengine-extension` 和对应的类型标签，配置编辑器等工具使用 `tool`
3. 保存后，机器人会在每日扫描时创建审核 Issue

**通过表单申请**

1. 打开[收录表单](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues/new?template=add-extension.yml)，在 **Platform** 选择 `github`（GitHub 仓库）或 `external`（第三方页面）
2. 在 **Source** 填仓库地址或第三方 HTTPS 项目链接，在 **Name** 填项目名称
3. 按需填写 **Types** 并提交 Issue，例如没有 GitHub 仓库的网页工具，平台选 `external`，类型填 `tool`

<details>
<summary>表单字段与填写示例</summary>

表单内容会公开，请勿填写密钥或私人链接

| 字段 | 填写说明 | 示例 |
| --- | --- | --- |
| `Platform` 必填 | 选择来源平台 | `github` 或 `external` |
| `Source` 必填 | 公开仓库的 `所有者/仓库名` 或完整网址，第三方填不含登录凭据的 HTTPS 项目页，上限 2048 字符 | `example/paper-lanterns` 或 `https://example.org/lanterns` |
| `Name` 必填 | 项目展示名 | 纸灯笼 |
| `Types` | 填写[类型 ID](types.json)，无需加 `craftengine-extension` | `resourcepack, craftengine-pack` |
| `Author` | 作者或团队署名，GitHub 留空时使用仓库所有者 | 星光工坊 |
| `Description` | 用一行说清项目能做什么 | 添加 8 款黄昏时自动亮起的纸灯笼 |
| `Discord` | 官方邀请链接 | `https://discord.gg/example` |
| `QQ` | 群号或官方入群链接 | `123456789` |
| `Translations` | 只填要翻译的字段，直接粘贴 JSON | `{"name":{"en":"Paper Lanterns"}}` |

手动申请不会自动导入已有的展示配置，首次收录时会记录仓库现状，供后续比对

提交后查看机器人回复，必填项有误请修改原 Issue，文本超限会截短，无效的可选字段会被跳过并注明原因

</details>

## 类型标签

在 **Topics** 中逐个添加标签，表单的 **Types** 用逗号分隔，如 `plugin, paid`，留空显示为「无分类」

| 插件 | 资源包 | CE 包 | 工具 | 付费 |
| --- | --- | --- | --- | --- |
| `plugin` | `resourcepack` | `craftengine-pack` | `tool` | `paid` |

## 项目展示与更新

<details>
<summary>设置项目名称、图标和背景图</summary>

### 自定义展示

在默认分支根目录创建 `craftengine-extension.json`，使用 UTF-8 编码，文件不超过 16 KiB

所有键均可选，只保留需要的键并替换示例值，类型在 **Topics** 中设置

```json
{
  "name": { "en": "Paper Lanterns", "zh-Hans": "纸灯笼" },
  "author": { "en": "Starlight Studio", "zh-Hans": "星光工坊" },
  "description": {
    "en": "Adds eight lanterns that light up at dusk.",
    "zh-Hans": "添加 8 款黄昏时自动亮起的纸灯笼"
  },
  "accent": "#E78C32",
  "icon": "assets/lantern.png",
  "background": "assets/lanterns.webp",
  "discord": "https://discord.gg/example",
  "qq": "123456789"
}
```

图片和 `craftengine-extension.json` 必须位于**同一仓库的默认分支**

`icon` 和 `background` 只填相对于仓库根目录的路径，**不支持任何 URL**，包括同一仓库的 GitHub 文件链接和 Raw 链接

| 键 | 用途与格式 |
| --- | --- |
| `name`、`author`、`description` | 依次为名称、署名和简介，可填语言对象，直接填字符串按英文处理 |
| `accent` | 强调色，填写六位十六进制颜色 `#RRGGBB` |
| `icon` | 正方形图标，边长 128–1024 px，最大 256 KiB |
| `background` | 背景图，宽 700–2800 px、高 200–800 px、宽高比 3∶1 至 4∶1，最大 1 MiB，推荐 1400 × 400 px |
| `discord`、`qq` | 仅在详情中展示，格式见下方「多语言、文字长度和入群链接」 |

- 路径写成 `assets/lantern.png`，不要写 `/assets/lantern.png` 或 `./assets/lantern.png`
- 用 `/` 分隔目录，文件名和目录名只用英文字母、数字、点、短横线或下划线，不能用单独的 `.` 或 `..` 作为路径段
- 使用 PNG、JPEG 或 WebP，扩展名须与格式一致，图片通过审核后由索引托管，背景图会居中裁剪

</details>

<details>
<summary>多语言、文字长度和入群链接</summary>

**翻译**　`en` 为英文，`zh-Hans` 为简体中文，可填一种或两种，表单的 `Translations` 仅支持以下三个键，按需选填

```json
{
  "name": { "zh-Hans": "纸灯笼" },
  "author": { "zh-Hans": "星光工坊" },
  "description": { "en": "Adds eight lanterns that light up at dusk." }
}
```

同一语言优先用表单译文，其次用仓库译文，缺少当前语言时依次回退到英文和原文

**文字长度**　名称、署名和简介均为单行纯文本，每种语言单独计算宽度，英文字母计 1，汉字、全角符号和宽表情通常计 2

| 宽度 | 名称 | 署名 | 简介 |
| --- | ---: | ---: | ---: |
| 卡片建议 | 22 | 18 | 72 |
| 收录上限 | 120 | 100 | 500 |

超长文本会截短，末尾的 `…` 计入上限

**社群**　表单值优先，只用官方 HTTPS 邀请链接，不用第三方短链

- Discord 支持 `https://discord.gg/<code>` 和 `https://discord.com/invite/<code>`，邀请码为 1–64 位英文字母、数字、短横线或下划线，不带查询参数
- QQ 可填 5–12 位群号，首位不能为 0，也可直接粘贴以下官方链接，保留原有参数

```text
https://qm.qq.com/q/<code>
https://qm.qq.com/cgi-bin/qm/qr
https://jq.qq.com/
https://qun.qq.com/universal-share/share
```

</details>

<details>
<summary>已收录项目的修改、自动更新与删除</summary>

任何人都可以在 Wiki 项目详情里选择**修改**或**删除**，表单会带入条目信息

- [修改](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues/new?template=edit-extension.yml)时核对整张表，保留需要的译文和链接，清空 `Types` 会移除全部类型，清空手填译文或社群信息后可能再次显示仓库值
- [删除](https://github.com/CraftEngine-Community/craftengine-extension-indexes/issues/new?template=remove-extension.yml)时在 `Source` 原样填写当前完整网址，`Reason` 填 1–1000 字的纯文本理由，仅移除索引条目
- 直接填表时，在[已发布的索引](https://raw.githubusercontent.com/CraftEngine-Community/craftengine-extension-indexes/data/index.json)找到项目，用 `issue@revision` 填写 `Entry`，如 `42@1`

所有已收录的 GitHub 仓库都会每日检查，包括手动申请的项目，第三方页面有变动时请提交修改

无冲突的类型变化和字段删除会自动同步，其他变更或冲突会提交复审，期间保留已审核的内容

</details>

## 索引维护

<details>
<summary>手动收录、申请审核与冲突处理</summary>

拥有 **Write、Maintain 或 Admin** 权限的协作者可审核新增和修改

1. 核对来源和过滤提示，如有新图片，按 Issue 中的链接下载 `extension-media` 检查
2. 评论 `/prepare` 生成草稿，把整段命令复制到同一 Issue 的**新评论**
3. 保留首行的草稿编号，编辑完整 JSON 后发送，工作流按这条评论发布，草稿失效时重新生成

```text
/merge <draft-id>
{
  "source": "github",
  "url": "https://github.com/example/paper-lanterns",
  "name": "Paper Lanterns",
  "author": "Starlight Studio",
  "description": "Adds eight lanterns that light up at dusk.",
  "types": ["plugin", "paid"]
}
```

上例六个键必留，`source` 和 `url` 不可改，`types` 用 ID 数组，`[]` 表示清空

可选的 `translations`、`discord`、`qq` 和 `display` 省略即删除，`display` 使用已校验的配置，图片只能保留已审或本次提议的索引路径，也可移除

**冲突**　对照原仓库值、已审值和新仓库值，草稿默认保留冲突项的已审值，改用仓库值时只移除对应的手填值

**拒绝**　评论 `/reject` 或添加 `rejected` 标签可关闭申请并跳过同一版本，重新审核时移除标签并重新打开 Issue

**手动收录**　在 `main` 运行 [GitHub 收录](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/add-github.yml)或[第三方收录](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/add-external.yml)，平台由工作流指定，其余参数与表单同名，参数名使用小写

两者都要填 `source`，GitHub 可省略 `name` 并使用仓库名，第三方必须填 `name`

</details>

<details>
<summary>部署、删除与恢复、黑名单和类型管理</summary>

1. 设置默认分支 `main`，启用 Issues 和 Actions，允许 `GITHUB_TOKEN` 使用工作流声明的 `contents` 和 `issues` 权限
2. 首次推送或手动运行 [Sync index configuration](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/index.yml) 创建标签和 `data` 分支，限制直接推送并保留工作流写入权限
3. [每日扫描](https://github.com/CraftEngine-Community/craftengine-extension-indexes/actions/workflows/discover.yml)在 UTC 20:17 运行，也可手动启动，本地用 Node.js 22+ 执行 `npm run preview` 可预览候选项目

| 操作 | 规则 |
| --- | --- |
| 删除与恢复 | 仅 Admin 可审核删除申请，在删除 Issue 评论 `/remove`，恢复时通过新的手动申请执行 `/prepare` 和 `/merge` |
| 仓库失效 | 仓库 ID 返回 404 或 410 时创建删除 Issue，确认时再次检查，仓库恢复或网络异常都会保留条目 |
| [黑名单](blocklist.json) | 例如 `{"owners":["example"],"ownerIds":[12345678]}`，用户名和组织名不区分大小写，账号 ID 用数字，命中任一项即跳过，已有条目不变 |
| [类型注册](types.json) | 例如 `"template": {"en":"Template","zh-Hans":"模板"}`，两种显示名各 1–80 字符，ID 只用小写字母、数字和短横线，最长 50 位，不能以短横线开头或使用 `craftengine-extension` |
| Issue 标签 | `automated` 自动发起，`manual` 手动发起，`duplicate` 引导至原帖，`superseded` 表示旧复审已过期 |

`data` 分支的 `index.json` 中，`tracking.source` 保存上次确认的仓库数据，`tracking.ownerId` 记录所有者账号 ID

`tracking.patch` 用 JSON Merge Patch 记录人工修改，`null` 删除字段，数组整组替换

Wiki 只读取合成后的 `index.bjson` 和 `media/` 图片，更新无需重建 Wiki

</details>
