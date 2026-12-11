import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PromptInput, PromptInputSubmit, PromptInputTextarea } from '@/components/ai-elements/prompt-input'
import { TooltipProvider } from '@/components/ui/tooltip'
import '@/index.css'

function Preview() {
  const [status, setStatus] = useState<'ready' | 'streaming'>('ready')
  const [count, setCount] = useState(0)
  return <TooltipProvider><main style={{ maxWidth: 640, margin: '60px auto', padding: 20 }}>
    <h1>LearnGraph 发送状态预览</h1>
    <p>实际共用组件，模拟 2 秒发送准备，不调用模型。</p>
    <p data-testid="count">请求数：{count}</p>
    <PromptInput onSubmit={async () => {
      if (status !== 'ready') return false
      setCount(n => n + 1)
      await new Promise(resolve => setTimeout(resolve, 2000))
      setStatus('streaming')
      return true
    }}>
      <PromptInputTextarea aria-label="输入消息" defaultValue="连续按回车测试" />
      <PromptInputSubmit status={status} onStop={() => setStatus('ready')} />
    </PromptInput>
  </main></TooltipProvider>
}
createRoot(document.getElementById('root')!).render(<Preview />)
