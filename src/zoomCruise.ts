export interface ZoomCruiseProfile {
  command: number;
  speed: number;
  observations: number[];
  plateau: boolean;
}

export const initialZoomCruise: ZoomCruiseProfile = {
  command: 0.54,
  speed: 3000,
  observations: [],
  plateau: false,
};

const maxCommand = 0.74;
const maxSpeed = 5000;
const trialStep = 0.05;
const requiredTrials = 3;

export function nextZoomCruiseCommand(profile: ZoomCruiseProfile): number | null {
  if (profile.plateau || profile.command >= maxCommand) return null;
  return Math.min(maxCommand, profile.command + trialStep);
}

export function recordZoomCruiseTrial(
  profile: ZoomCruiseProfile,
  speed: number | null,
): ZoomCruiseProfile {
  const command = nextZoomCruiseCommand(profile);
  if (command === null) return profile;
  if (speed === null || !Number.isFinite(speed) || speed <= 0 || speed > maxSpeed)
    return { ...profile, observations: [], plateau: true };
  const observations = [...profile.observations, speed];
  if (observations.length < requiredTrials) return { ...profile, observations };
  const conservativeSpeed = Math.min(...observations);
  if (conservativeSpeed < profile.speed * 1.05)
    return { ...profile, observations: [], plateau: true };
  return { command, speed: conservativeSpeed, observations: [], plateau: false };
}

export function canExploreZoomCruise(
  remaining: number,
  measuredSpeed: number,
  feedbackSeconds: number,
  brakingSeconds: number,
): boolean {
  if (feedbackSeconds > 0.25 || measuredSpeed < 1200 || measuredSpeed > maxSpeed) return false;
  // Budget for the velocity ceiling, full feedback interval, actuator response,
  // and an additional margin before the existing approach controller takes over.
  const stoppingBudget = maxSpeed * (Math.max(0.25, brakingSeconds) + feedbackSeconds + 0.15);
  return remaining > Math.max(4000, stoppingBudget + 1000);
}
