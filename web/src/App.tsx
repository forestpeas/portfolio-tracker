import { NavLink, Navigate, Route, Routes } from 'react-router-dom'
import { Dashboard } from './pages/Dashboard'
import { Transactions } from './pages/Transactions'
import { Platforms } from './pages/Platforms'

const NAV = [
  { to: '/dashboard', label: '总览' },
  { to: '/transactions', label: '交易流水' },
  { to: '/platforms', label: '平台管理' },
]

export function App() {
  return (
    <div className="app">
      <header className="topbar">
        <span className="topbar__brand">持仓管理</span>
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
      </header>

      <Routes>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/transactions" element={<Transactions />} />
        <Route path="/platforms" element={<Platforms />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </div>
  )
}
