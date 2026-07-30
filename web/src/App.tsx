import { NavLink, Navigate, Route, Routes } from 'react-router-dom'
import { useTheme } from './hooks/useTheme'
import { IconMoon, IconSun, IconTrendingUp } from './components/icons'
import { Analysis } from './pages/Analysis'
import { Dashboard } from './pages/Dashboard'
import { Funds } from './pages/Funds'
import { Transactions } from './pages/Transactions'
import { Platforms } from './pages/Platforms'

// 顺序即使用顺序：先看总览，再看分析（总览是「现在有多少」，分析是「怎么变过来的」，
// 两页看的是同一笔钱），然后录流水，资金是流水的另一半（钱怎么进出的），
// 平台管理是配置，放最后。
const NAV = [
  { to: '/dashboard', label: '总览' },
  { to: '/analysis', label: '分析' },
  { to: '/transactions', label: '交易流水' },
  { to: '/funds', label: '资金' },
  { to: '/platforms', label: '平台管理' },
]

export function App() {
  const { theme, toggle } = useTheme()
  const themeLabel = theme === 'dark' ? '切换到白天主题' : '切换到夜间主题'

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>
      <header className="topbar">
        <span className="topbar__brand">
          <span className="topbar__logo">
            <IconTrendingUp size={15} strokeWidth={2} />
          </span>
          <span className="topbar__name">持仓管理</span>
        </span>
        <nav className="topbar__nav">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                `topbar__link${isActive ? ' topbar__link--active' : ''}`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="topbar__spacer" />
        <button
          className="btn btn--ghost theme-toggle"
          onClick={toggle}
          title={themeLabel}
          aria-label={themeLabel}
        >
          {theme === 'dark' ? <IconSun size={16} /> : <IconMoon size={16} />}
        </button>
      </header>

      <Routes>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/analysis" element={<Analysis />} />
        <Route path="/transactions" element={<Transactions />} />
        <Route path="/funds" element={<Funds />} />
        <Route path="/platforms" element={<Platforms />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </div>
  )
}
