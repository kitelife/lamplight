# 青灯伴读（Lamplight）使用指南

青灯伴读（Lamplight）是一款基于 mygo 的桌面阅读辅助工具，用于阅读网页、本地 HTML 与 PDF 文档，并借助大模型对选中内容进行翻译和问答。

## 快速开始

```bash
bun install        # 安装依赖
bun run dev        # 启动桌面应用（开发模式）
bun run dev:web    # 仅启动前端（浏览器调试，使用 mock 数据）
```

## 打开文档

- **多标签页**：可同时打开多个文档，点击标签栏 `+` 新建
- **网页**：在顶部输入框填入 URL（或本地文件路径），回车打开
- **本地文件**：通过入口选择 PDF / HTML 文件；主页还会显示最近阅读的文档
- PDF 按页懒加载；扫描图像件（无可选文本）会提示无法划选

## 划选操作（核心用法）

在左侧原文中选中一段文字，浮出工具条：

| 操作 | 说明 |
|---|---|
| **翻译** | 英译中，译文流式展示在右侧面板 |
| **Ask…** | 输入 prompt，针对选中内容向大模型提问 |
| **标记** | 给选中内容写备注 |

- 结果以卡片形式出现在右侧面板，并与原文位置关联（可点击定位）
- 卡片底部有**追问**输入框：Enter 发送、Shift+Enter 换行，可多轮对话
- 卡片可删除、可整体清空

## 配置大模型

打开设置对话框：

1. **Provider 模式**（默认）：配置任意 Anthropic 兼容服务
   - 字段：名称、Base URL、API Token、Model
   - 支持添加多个服务商，**一键切换**当前生效的 Provider
2. **logoscode 模式**：改用本地 logoscode CLI 作为引擎，可指定命令路径与模型
3. **代理**：支持系统代理 / HTTP / SOCKS5，可配置绕过列表（用于页面请求）

配置持久化在用户数据目录 `settings.json`。

## 窗口行为

- 关闭窗口时应用**隐藏至托盘/Dock**，标签页与结果原地保留
- macOS/Linux 点击托盘图标（或 Dock 激活）即可恢复窗口；托盘右键菜单可退出

## 开发相关

```bash
bun run typecheck   # TypeScript 类型检查
bun run build       # 构建桌面应用
bun run build:web   # tsc + vite 构建 Web 版
go test ./...       # Go 后端测试（internal/app）
```
