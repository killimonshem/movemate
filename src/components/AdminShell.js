import React, { useEffect, useState } from 'react';
import './AdminShell.css';
import carProfile from '../assets/admin/car-profile.svg';
import caretDown from '../assets/admin/caret-down.svg';
import house from '../assets/admin/house.svg';
import listBullets from '../assets/admin/list-bullets.svg';
import chartBar from '../assets/admin/chart-bar.svg';
import qrCode from '../assets/admin/qr-code.svg';
import monitor from '../assets/admin/monitor.svg';
import link from '../assets/admin/link.svg';
import gearSix from '../assets/admin/gear-six.svg';
import usersThree from '../assets/admin/users-three.svg';
import phone from '../assets/admin/phone.svg';
import signOut from '../assets/admin/sign-out.svg';
import checkCircle from '../assets/admin/check-circle.svg';

export const navIcons = {
  Overview: house,
  Registrations: listBullets,
  Analytics: chartBar,
  Resources: qrCode,
  Screens: monitor,
  Integrations: link,
  'Venue settings': gearSix,
  'Special hours': gearSix,
  Team: usersThree,
};

// Icons are Phosphor SVGs exported from Figma. They are drawn as a mask so they
// take the text colour and follow light and dark themes.
export function AdminIcon({ src, size = 18 }) {
  return <span className="am-icon" aria-hidden="true" style={{ '--am-icon': `url("${src}")`, '--am-icon-size': size + 'px' }} />;
}

export function venueStatus(venue) {
  if (venue.draft) return { key: 'draft', label: 'Draft' };
  if (venue.archived_at) return { key: 'paused', label: 'Paused' };
  if (venue.accepting_registrations) return { key: 'live', label: 'Live' };
  return { key: 'closed', label: 'Closed now' };
}

function VenueSwitcher({ venue, venues, onVenueChange, status }) {
  return (
    <label className="am-venue">
      <span className="am-venue-copy">
        <strong>{venue.name || 'New venue'}</strong>
        <span className="am-venue-status">
          <span className={'am-dot am-dot-' + status.key} />
          {status.key === 'draft' ? 'Draft · not published' : status.label + ' · Europe/London'}
        </span>
      </span>
      {venues?.length > 1 && (
        <>
          <AdminIcon src={caretDown} size={16} />
          <select aria-label="Switch venue" value={venue.id} onChange={(event) => onVenueChange(event.target.value)}>
            {venues.map((item) => <option key={item.id} value={item.id}>{item.name}{item.archived_at ? ' (archived)' : ''}</option>)}
          </select>
        </>
      )}
    </label>
  );
}

export default function AdminShell({ venue, venues, onVenueChange, items, current, onSelect, onSignOut, disabled = [], children }) {
  const status = venue ? venueStatus(venue) : null;
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  function select(name) {
    setMenuOpen(false);
    onSelect(name);
  }

  const nav = (compact) => (
    <>
      <nav className="am-nav" aria-label={compact ? 'Venue sections menu' : 'Venue sections'}>
        {items.map((name) => (
          <button key={name} type="button" className="am-nav-item" aria-current={current === name ? 'page' : undefined}
            disabled={disabled.includes(name)} onClick={() => select(name)}>
            <AdminIcon src={navIcons[name] || house} />
            {name}
            {compact && current === name && <span className="am-nav-check"><AdminIcon src={checkCircle} size={16} /></span>}
          </button>
        ))}
      </nav>
      {compact && venue && <VenueSwitcher venue={venue} venues={venues} onVenueChange={(id) => { setMenuOpen(false); onVenueChange(id); }} status={status} />}
      <div className="am-nav am-nav-foot">
        <a className="am-nav-item" href={'/attendant' + (venue?.id ? '?venue=' + venue.id : '')}>
          <AdminIcon src={phone} />
          Car park staff view
        </a>
        <button type="button" className="am-nav-item" onClick={onSignOut}>
          <AdminIcon src={signOut} />
          Sign out
        </button>
      </div>
    </>
  );

  return (
    <div className="am-shell">
      <aside className="am-sidebar">
        <a className="am-brand" href="/">
          <span className="am-mark"><AdminIcon src={carProfile} /></span>
          MoveMate
        </a>
        {venue && <VenueSwitcher venue={venue} venues={venues} onVenueChange={onVenueChange} status={status} />}
        {nav(false)}
      </aside>
      <div className="am-topbar">
        <button type="button" className="am-topbar-button" aria-expanded={menuOpen} aria-controls="am-menu" onClick={() => setMenuOpen((open) => !open)}>
          <span className="am-mark"><AdminIcon src={carProfile} /></span>
          <span>{current}</span>
          <span className={'am-topbar-caret' + (menuOpen ? ' is-open' : '')}><AdminIcon src={caretDown} size={20} /></span>
        </button>
        {menuOpen && (
          <>
            <div className="am-menu-scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" />
            <div id="am-menu" className="am-menu">{nav(true)}</div>
          </>
        )}
      </div>
      <main className="am-main pk-page">{children}</main>
    </div>
  );
}
