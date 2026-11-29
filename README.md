# 坎昆旅行行程本 · 公共网页版

公开网址：<https://kaikungao.github.io/cancun-trip/>

任何人都能打开和使用；用邮箱注册登录后可以设置用户名、邀请朋友，两人实时共同编辑同一份行程，并能看到对方是否在线。

- 网页托管：GitHub Pages（本仓库 `main` 分支根目录）
- 账号与数据：Google Firebase 项目 `cancun-trip-ef966`（Authentication 邮箱密码登录 + Firestore 实时数据库），免费额度足够两个人用

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.html` | 页面骨架：侧边栏 / 底部标签栏、五个视图（概览、行程、周边景点、酒店里、同伴）、添加面板 |
| `styles.css` | 全部样式，颜色走 token，自动适配深色模式和手机 |
| `app.js` | 页面逻辑：路由、行程时间线（三餐 + 上午 / 下午 / 晚上）、景点卡片、地图、Firebase 登录 / 邀请 / 同步 / 在线状态 |
| `agent.js` | 行程助手：对话界面，用 Anthropic SDK 在浏览器里调用 Claude，通过工具改行程，可撤销 |
| `data.js` | 行程数据：日期、分类、景点与酒店活动、吃饭的地方、两套带三餐和时间的推荐。改内容只改这里 |
| `firebase-config.js` | Firebase Web 配置（公开值，不是密钥） |
| `firestore.rules` | Firestore 安全规则，改动后要在 Firebase 控制台 → Firestore → Rules 里重新粘贴发布 |

## 发布更新

```bash
cd site && git add -A && git commit -m "说明" && git push
```

GitHub Pages 约 30 秒后更新。浏览器会缓存 10 分钟，所以改了 `app.js` / `styles.css` / `data.js` 时，把 `index.html` 和 `app.js` 里的 `?v=` 版本号一起改一下。

## 数据结构（Firestore）

- `trips/{tripId}`：`{ name, ownerUid, ownerEmail, members: [email…], createdAt }`
- `trips/{tripId}/days/{YYYY-MM-DD}`：`{ v: 3, meals: { b, l, d }, am: [id…], pm: [id…], eve: [id…], times: { 'b' | 'l' | 'd' | 活动 id: 'HH:MM' }, note, items（给旧版看的扁平列表）, updatedAt, updatedBy(email) }`
- `trips/{tripId}/members/{uid}`：`{ email, name, color, lastSeen }`（资料 + 在线心跳，30 秒一次）
- `invites/{email}`：`{ trips: [tripId…] }`（某邮箱被邀请进了哪些行程）

## 使用方式

1. 打开网址，到「同伴」页填邮箱和密码，第一次点「注册新账号」。
2. 登录后页面顶部会提示设置用户名；在「同伴」页输入朋友的邮箱点「邀请」。
3. 朋友打开同一个网址，用那个邮箱注册登录，看到的就是同一份行程。两边改动实时同步，每一天右上角显示最后是谁改的，侧边栏和「同伴」页显示对方是否在线。

## 行程助手

页面右下角的「助手」可以对话改行程，比如「把 11/23 晚餐换成日料，七点」。

- 模型：Claude Opus 5.5（`claude-opus-5-5`），通过官方 SDK `@anthropic-ai/sdk` 在浏览器里直接调用 Messages API，没有后端。
- 密钥：每个使用者在面板里填自己的 Anthropic API 密钥，只存在那台设备浏览器的 localStorage（`cancun-agent-key`），不进仓库、不进 Firestore。
- 工具：`set_day`、`set_meal`、`add_activity`、`remove_activity`、`set_note`、`get_plan`、`get_details`，都在 `app.js` 的 `plannerApi` 里做校验（id 是否存在、餐厅是否供应那一餐、是否超过 1 小时车程）。
- 每次回复下面列出实际改动，可以一键撤销；助手的改动和手动改动一样会同步给同伴。
- 如果以后想让朋友不填密钥也能用，需要加一个保存密钥的小后端（例如 Cloudflare Worker）做转发。
