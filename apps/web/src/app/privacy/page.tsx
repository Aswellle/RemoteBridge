import Link from 'next/link';

export const metadata = {
  title: '隐私与 P2P 说明 — RemoteBridge',
  description: 'RemoteBridge Connect 的数据处理、P2P IP 暴露与文件传输路径说明',
};

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-12 text-foreground">
      <h1 className="text-3xl font-semibold">隐私与 P2P 说明</h1>
      <p className="mt-3 text-sm text-muted-foreground">
        本页说明 RemoteBridge Connect / 自托管 Relay 处理哪些数据、不处理哪些数据，
        以及 P2P、TURN、WSS 三种文件路径对网络暴露的影响。
      </p>

      <section className="mt-8 space-y-3 text-sm leading-6">
        <h2 className="text-xl font-semibold">1. 服务处理的数据</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>Host / Client 注册信息、会话元数据（hostId、clientId、会话过期时间）。</li>
          <li>PIN 只以加盐哈希与 HMAC 索引保存，不保存明文；连接失败会写入安全审计日志。</li>
          <li>控制面消息、目录授权、下载令牌与访问日志；Relay 只转发文件内容，不落盘保存（P2P 直连时文件不经过 Relay）。</li>
          <li>运营指标只聚合路径、字节数、RTT、失败率与回退原因，不记录文件名、路径、IP、SDP 或 candidate 文本。</li>
        </ul>
      </section>

      <section className="mt-8 space-y-3 text-sm leading-6">
        <h2 className="text-xl font-semibold">2. P2P 会暴露什么</h2>
        <p>
          文件走 P2P（WebRTC DataChannel）时，双方会交换 ICE candidate，其中可能包含
          本机局域网地址或公网 IP。对端可以直接看到这些地址；直连流量不经过 Relay。
        </p>
        <p>
          如果不想暴露网络地址，可选择“仅中继”传输策略：文件通过 TURN 或现有
          WSS Relay 转发，对端只能看到 TURN/Relay 地址。TURN 只转发端到端加密的
          DTLS 流量，不持有 DataChannel 明文。
        </p>
      </section>

      <section className="mt-8 space-y-3 text-sm leading-6">
        <h2 className="text-xl font-semibold">3. 数据保留</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>消息按配置的保留期清理（默认 90 天）；安全与访问日志同样受保留策略约束。</li>
          <li>SDP、ICE candidate、TURN 短时凭证不写入数据库，也不会记录到长期日志。</li>
          <li>上传临时文件在完成、取消或暂停 TTL 到期后清理；下载令牌单次使用。</li>
        </ul>
      </section>

      <section className="mt-8 space-y-3 text-sm leading-6">
        <h2 className="text-xl font-semibold">4. 滥用防护</h2>
        <ul className="list-disc space-y-1 pl-5">
          <li>认证与连接端点有速率限制；Connect 对单个 Host / Client 的活跃会话数设上限。</li>
          <li>TURN 使用短时凭证、签发配额、allocation/带宽上限；匿名 TURN 不可用。</li>
          <li>上传有单文件大小、并发与配额限制；会话吊销会立即停止传输。</li>
        </ul>
      </section>

      <section className="mt-8 space-y-3 text-sm leading-6">
        <h2 className="text-xl font-semibold">5. 部署者信息</h2>
        <p className="text-muted-foreground">
          自托管部署由部署者负责隐私声明与数据治理。正式 Connect 服务上线前，
          运营方需在此处补充主体名称、联系方式、数据保留期限与合规说明。
        </p>
      </section>

      <div className="mt-10">
        <Link href="/" className="text-sm text-accent-text underline underline-offset-2">
          返回连接页
        </Link>
      </div>
    </main>
  );
}
