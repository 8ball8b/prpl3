#[no_mangle]
pub extern "C" fn prpl3_clamp_loop_point(point: f64, duration: f64) -> f64 {
    if !point.is_finite() || !duration.is_finite() || duration <= 0.0 {
        return 0.0;
    }

    point.clamp(0.0, duration)
}

#[no_mangle]
pub extern "C" fn prpl3_loop_target(
    current_time: f64,
    start: f64,
    end: f64,
    enabled: u32,
) -> f64 {
    if enabled == 0
        || !current_time.is_finite()
        || !start.is_finite()
        || !end.is_finite()
        || start < 0.0
        || end <= start
    {
        return -1.0;
    }

    if current_time >= end {
        start
    } else {
        -1.0
    }
}

#[no_mangle]
pub extern "C" fn prpl3_credited_milliseconds(
    previous_media_time: f64,
    current_media_time: f64,
    elapsed_wall_milliseconds: f64,
) -> f64 {
    let media_delta = current_media_time - previous_media_time;
    if !media_delta.is_finite()
        || !elapsed_wall_milliseconds.is_finite()
        || media_delta <= 0.0
        || elapsed_wall_milliseconds <= 0.0
    {
        return 0.0;
    }

    (media_delta * 1000.0).min(elapsed_wall_milliseconds)
}

#[no_mangle]
pub extern "C" fn prpl3_crossfade_out_gain(progress: f64) -> f64 {
    if !progress.is_finite() {
        return 1.0;
    }

    let progress = progress.clamp(0.0, 1.0);
    if progress >= 1.0 {
        return 0.0;
    }

    (progress * std::f64::consts::FRAC_PI_2).cos()
}

#[no_mangle]
pub extern "C" fn prpl3_crossfade_in_gain(progress: f64) -> f64 {
    if !progress.is_finite() {
        return 0.0;
    }

    let progress = progress.clamp(0.0, 1.0);
    if progress <= 0.0 {
        return 0.0;
    }
    if progress >= 1.0 {
        return 1.0;
    }

    (progress * std::f64::consts::FRAC_PI_2).sin()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_loop_points_to_track_duration() {
        assert_eq!(prpl3_clamp_loop_point(-2.0, 30.0), 0.0);
        assert_eq!(prpl3_clamp_loop_point(34.0, 30.0), 30.0);
        assert_eq!(prpl3_clamp_loop_point(12.5, 30.0), 12.5);
        assert_eq!(prpl3_clamp_loop_point(12.5, f64::NAN), 0.0);
    }

    #[test]
    fn jumps_to_loop_start_at_the_end_only_when_enabled() {
        assert_eq!(prpl3_loop_target(8.0, 2.0, 8.0, 1), 2.0);
        assert_eq!(prpl3_loop_target(7.9, 2.0, 8.0, 1), -1.0);
        assert_eq!(prpl3_loop_target(8.0, 2.0, 8.0, 0), -1.0);
        assert_eq!(prpl3_loop_target(8.0, 8.0, 2.0, 1), -1.0);
    }

    #[test]
    fn credits_only_forward_playback_and_never_exceeds_elapsed_wall_time() {
        assert_eq!(prpl3_credited_milliseconds(1.0, 2.0, 900.0), 900.0);
        assert_eq!(prpl3_credited_milliseconds(1.0, 1.5, 1000.0), 500.0);
        assert_eq!(prpl3_credited_milliseconds(2.0, 1.0, 1000.0), 0.0);
    }

    #[test]
    fn crossfade_uses_equal_power_gains_and_clamps_progress() {
        assert_eq!(prpl3_crossfade_out_gain(0.0), 1.0);
        assert_eq!(prpl3_crossfade_in_gain(0.0), 0.0);
        assert!((prpl3_crossfade_out_gain(0.5) - 0.7071067811865476).abs() < 1e-12);
        assert!((prpl3_crossfade_in_gain(0.5) - 0.7071067811865475).abs() < 1e-12);
        assert_eq!(prpl3_crossfade_out_gain(2.0), 0.0);
        assert_eq!(prpl3_crossfade_in_gain(-1.0), 0.0);
        assert_eq!(prpl3_crossfade_in_gain(f64::NAN), 0.0);
    }
}
