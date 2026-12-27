# 轻聊空间 (Vercel + Ably + Upstash Redis)

参考**微信交互结构**与 **Apple Human Interface Guidelines (HIG)** 现代毛玻璃质感设计的超轻量在线聊天室，零构建依赖、首屏秒开，消息云端留存 7 天自动过期销毁。

## 目录结构

```text
.
├── index.html          # 零构建单页前端（登录视图 + 微信结构毛玻璃聊天界面）
├── package.json        # 后端 Serverless 依赖 (@upstash/redis, ably)
├── vercel.json         # 安全响应头配置
├── .env.example        # 环境变量模板
└── api/
    ├── messages.js     # GET: 读取最近 7 天聊天记录
    └── send.js         # POST: 写入 Redis (7天 TTL) 并触发 Ably 实时广播
```

## 快速部署步骤

1. **配置前端只读密钥**：打开 `index.html`，将第 392 行的 `ABLY_SUBSCRIBE_KEY` 替换为你 Ably 后台创建的**仅勾选 `subscribe` 权限**的只读 Key。
2. **上传代码**：将全部文件上传到你的 GitHub 仓库。
3. **导入 Vercel**：在 Vercel 控制台导入该 GitHub 仓库并点击 Deploy。
4. **绑定 Upstash Redis**：在 Vercel 项目顶部点击 `Storage` -> `Marketplace` -> 选择 `Upstash for Redis`（Free 免费套餐）关联到当前项目（会自动注入 `UPSTASH_REDIS_REST_URL` 和 `UPSTASH_REDIS_REST_TOKEN`）。
5. **配置后端 Ably 密钥**：在 Vercel 项目 `Settings` -> `Environment Variables` 中新增 `ABLY_API_KEY`（填入 Ably 具备 `publish` 权限的 Key），随后在 `Deployments` 中点击 `Redeploy` 即可。
6. **国内访问优化**：在 Vercel `Settings` -> `Domains` 中绑定你自己的域名即可在中国大陆稳定快速访问。
