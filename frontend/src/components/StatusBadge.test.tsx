import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusBadge } from './StatusBadge';

describe('StatusBadge', () => {
  it('renders active status with green-ish classes', () => {
    render(<StatusBadge status="active" />);
    const el = screen.getByTestId('status-badge');
    expect(el.getAttribute('data-status')).toBe('active');
    expect(el.className).toContain('bg-green-100');
    expect(el.textContent).toBe('在用');
  });

  it('renders error status with red-ish classes', () => {
    render(<StatusBadge status="error" />);
    const el = screen.getByTestId('status-badge');
    expect(el.className).toContain('bg-red-100');
    expect(el.textContent).toBe('异常');
  });

  it('renders pending status with amber classes', () => {
    render(<StatusBadge status="pending" />);
    const el = screen.getByTestId('status-badge');
    expect(el.className).toContain('bg-amber-100');
    expect(el.textContent).toBe('待激活');
  });

  it('renders disconnected status with slate classes', () => {
    render(<StatusBadge status="disconnected" />);
    const el = screen.getByTestId('status-badge');
    expect(el.className).toContain('bg-slate-100');
    expect(el.textContent).toBe('已断开');
  });

  it('falls back to status string for unknown values', () => {
    render(<StatusBadge status="unknown_state" />);
    expect(screen.getByTestId('status-badge').textContent).toBe(
      'unknown_state',
    );
  });
});
