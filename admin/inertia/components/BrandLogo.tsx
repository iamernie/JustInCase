// JustInCase: theme-aware brand logo. Variant is chosen by text contrast against the
// page surface (brand guide): light theme -> "light" (dark wordmark), dark theme -> "dark" (ivory wordmark).
import { useThemeContext } from '~/providers/ThemeProvider'

const SOURCES = {
  horizontal: { light: '/brand/logos/horizontal-light-600w.png', dark: '/brand/logos/horizontal-dark-600w.png' },
  stacked: { light: '/brand/logos/stacked-light-512w.png', dark: '/brand/logos/stacked-dark-512w.png' },
} as const

interface BrandLogoProps {
  variant: keyof typeof SOURCES
  className?: string
}

export default function BrandLogo({ variant, className }: BrandLogoProps) {
  const { theme } = useThemeContext()
  return <img src={SOURCES[variant][theme]} alt="Project JustInCase Logo" className={className} />
}
