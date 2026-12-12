import { describe, it, expect, afterEach } from 'bun:test';
import { render, screen, cleanup } from '@testing-library/react';
import { ConversionResultNotice } from '../ConversionResultNotice';

afterEach(() => {
  cleanup();
});

describe('ConversionResultNotice', () => {
  it('a failed prepare has its own heading and says nothing about ownership or running state', () => {
    render(<ConversionResultNotice result={{ kind: 'prepare-failed', reason: 'delivery timed out' }} account="team" />);
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('The agent could not be asked to preparedelivery timed out');
  });

  it('a conversion that did not complete names that, with the reason and the paused note', () => {
    render(
      <ConversionResultNotice
        result={{ kind: 'not-completed', reason: 'copy failed', runningAsPreviousOwner: false }}
        account="team"
      />,
    );
    expect(screen.getByText('The conversion did not complete. The session is still a personal session.')).toBeTruthy();
    expect(screen.getByText('copy failed')).toBeTruthy();
    expect(screen.getByText('The session is paused. Resume it by hand from the dashboard.')).toBeTruthy();
  });
});
