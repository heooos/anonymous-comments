# 匿名留言板（anonymous-comments）

纯静态页面托管在 GitHub Pages，匿名访客提交评论，评论自动写入本仓库的 `comments.json`。

## 在线地址

- 页面：https://heooos.github.io/anonymous-comments/
- 评论数据：仓库根目录 `comments.json`

## 架构说明

GitHub Pages 只托管静态文件，不能安全保管写入仓库的令牌。因此使用：

1. **GitHub Pages + GitHub Actions**：只发布 `public/` 目录为静态站点。
2. **Cloudflare Workers（`worker/index.mjs`）**：接收匿名 `POST /api/comments`，校验长度、蜜罐字段、来源和基础频率限制。
3. **专用 GitHub App（私有）**：只授予本仓库 `contents: write` 权限。Worker 用私钥自动签发短期安装令牌，将评论提交到 `main` 分支的 `comments.json`。令牌和私钥只存于 Cloudflare Secrets，不暴露在前端。
4. **读取缓存**：`GET /api/comments` 缓存 15 秒；新评论提交成功后主动清除缓存，刷新页面即可看到。

## 目录结构

```text
anonymous-comments/
├── .github/workflows/pages.yml   # Pages 自动发布工作流
├── public/                       # 发布的静态页面
│   ├── index.html
│   └── config.js                 # Worker 接口地址配置
├── worker/index.mjs              # Cloudflare Worker 后端
├── wrangler.toml                 # Worker 配置
├── comments.json                 # 评论数据（首次提交时自动创建）
└── README.md
```

## 运维说明

- **查看/删除评论**：直接编辑或删除仓库根目录的 `comments.json`（每条评论有唯一 `id`），提交后 15 秒内页面同步。
- **防滥用限制**：Worker 内置单 IP 10 分钟最多 5 条的基础限流（基于实例内存，属于轻量防护）、隐藏蜜罐字段和链接数量限制。若未来遭遇有组织的垃圾评论，建议开启 Cloudflare Turnstile。
- **并发写入**：Worker 更新 `comments.json` 时携带文件 SHA，遇到冲突（409/422）会自动重试 5 次。
