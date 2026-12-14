import StaggeredMenu from './reactbits/StaggeredMenu.jsx';
import { useAuth } from '../lib/auth';
import { SOCIAL_LINKS } from '../config/social';

const SECTIONS: [string, string][] = [['work', 'Work'], ['build', 'Capabilities'], ['trust', 'Engineering'], ['membership', 'Membership'], ['contact', 'Contact']];

/**
 * Site navigation (StaggeredMenu). Section items scroll within the landing page; route items use the router,
 * so nothing reloads. Shows "Portal" when signed in and "Sign in" when not, exactly like the old navbar.
 */
export function SiteMenu({ onNav, onOpenChange }: { onNav: (id: string) => void; onOpenChange?: (open: boolean) => void }) {
  const { user } = useAuth();
  const portal = user ? (user.role === 'admin' ? '/admin' : '/app') : '/auth';
  const items = [
    // Scroll after the menu has closed and released the scroll lock.
    ...SECTIONS.map(([id, label]) => ({ label, link: `#${id}`, ariaLabel: `Go to ${label}`, onSelect: () => requestAnimationFrame(() => onNav(id)) })),
    { label: 'Start a project', to: '/start', ariaLabel: 'Start a project' },
    { label: user ? 'Portal' : 'Sign in', to: portal, ariaLabel: user ? 'Open your portal' : 'Client sign in' },
  ];
  return (
    <StaggeredMenu
      className="site-menu"
      isFixed
      position="right"
      items={items}
      socialItems={SOCIAL_LINKS}
      displaySocials={SOCIAL_LINKS.length > 0}
      displayItemNumbering
      logoUrl="/brand/creston-dot.svg"
      menuButtonColor="#f4f2ec"
      openMenuButtonColor="#f4f2ec"
      changeMenuColorOnOpen={false}
      colors={['#131316', '#1b1b20']}
      accentColor="#dcc9a1"
      onMenuOpen={() => onOpenChange?.(true)}
      onMenuClose={() => onOpenChange?.(false)}
    />
  );
}
