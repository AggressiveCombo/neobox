//! Room/game settings (the original's settings class), with the original
//! defaults and the `/set <name> <value>` parameter names.

/// Game modes.
pub mod mode {
    pub const KILLS: i32 = 0;
    pub const LIVES: i32 = 1;
    pub const ROUNDS: i32 = 2;
    pub const TEAM_ROUNDS: i32 = 3;
    pub const ENDLESS_TEAMS: i32 = 4;
    pub const LIVES_TEAMS: i32 = 5;
    pub const ENDLESS: i32 = 6;

    /// The score a room starts from when the host picks mode `m` (the original's mode dropdown).
    pub fn default_limit(m: i32) -> f64 {
        match m {
            KILLS => 25.0,
            ROUNDS => 3.0,
            LIVES_TEAMS => 50.0,
            ENDLESS => 99.0,
            _ => 5.0,
        }
    }
}

/// Missing fields deserialise to their defaults, so `{}` is the default
/// settings (offline games, older replays).
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct GameSettings {
    /// `gsFightersCollide`: players' contact rays see other players.
    pub fighters_collide: bool,
    pub record_mode: bool,
    /// Original key `W`: no known meaning; the sim never reads it. Kept so
    /// the serialised shape does not change.
    #[serde(rename = "w")]
    pub flag_w: bool,
    /// timeScale: physics step is `1 / time_scale` seconds per tick.
    pub time_scale: f64,
    /// gravityOffset added to the map gravity.
    pub gravity_offset: f64,
    /// gameMode.
    pub game_mode: i32,
    /// pushPlayers.
    pub push_players: bool,
    /// pushRange.
    pub push_range: f64,
    /// pushDelay.
    pub push_delay: f64,
    /// maxStamina.
    pub max_stamina: f64,
    /// pushMinAmmoToStartPush.
    pub push_min_ammo: f64,
    /// pushAmmoSpendIfPushing.
    pub push_spend: f64,
    /// pushAmmoSpendAtFirstPushFrame.
    pub push_first_spend: f64,
    /// pushAmmoReplenish.
    pub ammo_regen: f64,
    /// bbPower.
    pub bat_power: f64,
    /// bbRange.
    pub bat_range: f64,
    /// bbAngleVariance (degrees).
    pub bat_angle: f64,
    /// bbHoldUntil.
    pub bat_hold_until: f64,
    /// bbFireOn.
    pub bat_fire_on: f64,
    /// bbInitAmmoCost.
    pub bat_init_cost: f64,
    /// bbHoldAmmoCost.
    pub bat_hold_cost: f64,
    /// bbFireFramesLength.
    pub bat_fire_frames: f64,
    /// bbHideAfterFireFrames.
    pub bat_hide_after: f64,
    /// bbResetOn.
    pub bat_reset_on: f64,
    /// bbEnabled.
    pub bat_enabled: bool,
    /// dashInitDelay.
    pub dash_init_delay: f64,
    /// dashActiveLength.
    pub dash_active: f64,
    /// dashCoolDownAfterLength.
    pub dash_cooldown: f64,
    /// dashBoostSpeed.
    pub dash_boost: f64,
    /// dashAmmoCost.
    pub dash_cost: f64,
    /// dashEnabled.
    pub dash_enabled: bool,
    /// parachuteEnabled.
    pub parachute_enabled: bool,
    /// rkAmmoNeeded.
    pub rocket_cost: f64,
    /// rkVelocity.
    pub rocket_speed: f64,
    /// rkAimRate.
    pub rocket_aim_rate: f64,
    /// rkBulletRound.
    pub rocket_round: bool,
    /// rkBulletRadius.
    pub rocket_radius: f64,
    /// rkBulletAge.
    pub rocket_age: f64,
    /// rkBulletTurnRate.
    pub rocket_turn_rate: f64,
    /// rkBulletGravityScale.
    pub rocket_gravity_scale: f64,
    /// rkBulletBounces.
    pub rocket_bounces: bool,
    /// rkBulletRestitution.
    pub rocket_restitution: f64,
    /// rkBulletBounceCountLimit.
    pub rocket_bounce_limit: f64,
    /// rkSelfBatScale.
    pub rocket_self_bat_scale: f64,
    /// rkExplodeRadius.
    pub rocket_explode_radius: f64,
    /// rkExplodePush.
    pub rocket_explode_push: f64,
    /// egEnabled.
    pub egg_enabled: bool,
    /// egSize.
    pub egg_size: f64,
    /// egAge.
    pub egg_age: f64,
    /// egGravityScale (unused by the original's throw code).
    pub egg_gravity_scale: f64,
    /// egRestitution.
    pub egg_restitution: f64,
    /// egExplodeRadius.
    pub egg_explode_radius: f64,
    /// egStartSpin.
    pub egg_spin: f64,
    /// egMaxThrowPower.
    pub egg_power: f64,
    /// egAmmoNeeded.
    pub egg_cost: f64,
    /// egDelay1.
    pub egg_delay1: f64,
    /// egDelay2.
    pub egg_delay2: f64,
    /// egDelayBeforeAmmoUse.
    pub egg_delay_ammo: f64,
    /// egAimRate.
    pub egg_aim_rate: f64,
    /// egShape.
    pub egg_shape: f64,
    /// playerSize (width/height).
    pub player_width: f64,
    pub player_height: f64,
    /// objectiveLimit (lives, kills, rounds, score...).
    pub objective_limit: f64,
    /// Credited kills before becoming a ghost (0 = never).
    pub ghost_after: f64,
    /// Ghost linear damping.
    pub ghost_damping: f64,
    /// Ghost move force.
    pub ghost_force: f64,
    /// Ghost stamina regen.
    pub ghost_regen: f64,
    /// Ghost rocket speed.
    pub ghost_rocket_speed: f64,
    /// Ghost rocket radius.
    pub ghost_rocket_radius: f64,
    /// Ghost rocket age.
    pub ghost_rocket_age: f64,
    /// Ghost rocket turn rate.
    pub ghost_rocket_turn: f64,
    /// Ghost rocket explode radius.
    pub ghost_rocket_explode: f64,
    /// Fixed spawn assignment (spawn index = player id).
    pub fixed_spawns: bool,
}

impl Default for GameSettings {
    fn default() -> Self {
        GameSettings {
            fighters_collide: false,
            record_mode: false,
            flag_w: false,
            time_scale: 30.0,
            gravity_offset: 0.0,
            game_mode: mode::LIVES,
            push_players: true,
            push_range: 7.0,
            push_delay: 1.0,
            max_stamina: 100.0,
            push_min_ammo: 10.0,
            push_spend: 5.0,
            push_first_spend: 10.0,
            ammo_regen: 1.0,
            bat_power: 120.0,
            bat_range: 2.1,
            bat_angle: 30.0,
            bat_hold_until: 8.0,
            bat_fire_on: 13.0,
            bat_init_cost: 0.0,
            bat_hold_cost: 1.5,
            bat_fire_frames: 3.0,
            bat_hide_after: 3.0,
            bat_reset_on: 35.0,
            bat_enabled: true,
            dash_init_delay: 3.0,
            dash_active: 6.0,
            dash_cooldown: 8.0,
            dash_boost: 15.0,
            dash_cost: 30.0,
            dash_enabled: false,
            parachute_enabled: false,
            rocket_cost: 70.0,
            rocket_speed: 15.0,
            rocket_aim_rate: 0.12,
            rocket_round: false,
            rocket_radius: 0.11,
            rocket_age: 70.0,
            rocket_turn_rate: 0.025,
            rocket_gravity_scale: 0.0,
            rocket_bounces: false,
            rocket_restitution: 1.0,
            rocket_bounce_limit: 5.0,
            rocket_self_bat_scale: 0.0,
            rocket_explode_radius: 1.0,
            rocket_explode_push: 40.0,
            egg_enabled: false,
            egg_size: 0.11,
            egg_age: 70.0,
            egg_gravity_scale: 1.0,
            egg_restitution: 0.5,
            egg_explode_radius: 3.0,
            egg_spin: 0.09,
            egg_power: 20.0,
            egg_cost: 75.0,
            egg_delay1: 5.0,
            egg_delay2: 40.0,
            egg_delay_ammo: 15.0,
            egg_aim_rate: 0.12,
            egg_shape: 2.0,
            player_width: 0.8,
            player_height: 0.8,
            objective_limit: 5.0,
            ghost_after: 0.0,
            ghost_damping: 2.0,
            ghost_force: 55.0,
            ghost_regen: 5.0,
            ghost_rocket_speed: 7.0,
            ghost_rocket_radius: 0.08,
            ghost_rocket_age: 70.0,
            ghost_rocket_turn: 0.025,
            ghost_rocket_explode: 1.0,
            fixed_spawns: false,
        }
    }
}

/// JS `parseFloat` (leading numeric prefix).
fn parse_float(s: &str) -> f64 {
    let t = s.trim_start();
    let b = t.as_bytes();
    let mut end = 0;
    let mut seen_digit = false;
    let mut seen_dot = false;
    let mut seen_exp = false;
    if end < b.len() && (b[end] == b'+' || b[end] == b'-') {
        end += 1;
    }
    if t[end..].starts_with("Infinity") {
        return if b.first() == Some(&b'-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    while end < b.len() {
        let c = b[end];
        if c.is_ascii_digit() {
            seen_digit = true;
        } else if c == b'.' && !seen_dot && !seen_exp {
            seen_dot = true;
        } else if (c == b'e' || c == b'E') && seen_digit && !seen_exp {
            let mut k = end + 1;
            if k < b.len() && (b[k] == b'+' || b[k] == b'-') {
                k += 1;
            }
            if k < b.len() && b[k].is_ascii_digit() {
                seen_exp = true;
                end = k;
                continue;
            }
            break;
        } else {
            break;
        }
        end += 1;
    }
    if !seen_digit {
        return f64::NAN;
    }
    t[..end].parse::<f64>().unwrap_or(f64::NAN)
}

/// JS `parseInt(s)` (base 10).
fn parse_int(s: &str) -> f64 {
    let t = s.trim_start();
    let (neg, rest) = match t.as_bytes().first() {
        Some(b'-') => (true, &t[1..]),
        Some(b'+') => (false, &t[1..]),
        _ => (false, t),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return f64::NAN;
    }
    let v: f64 = digits.parse().unwrap_or(f64::NAN);
    if neg { -v } else { v }
}

impl GameSettings {
    /// Team modes use teams 2 (red) and 3 (blue).
    pub fn is_team_mode(&self) -> bool {
        matches!(self.game_mode, 3..=5)
    }

    /// neobox safety limits for host settings. The original accepts any
    /// value, and some of them freeze or crash every client (e.g.
    /// `timeScale 0` makes the physics step infinite). Returns the first
    /// offending setting name.
    pub fn validate(&self) -> Result<(), &'static str> {
        let finite = |v: f64| v.is_finite();
        if !(finite(self.time_scale) && self.time_scale >= 1.0 && self.time_scale <= 1000.0) {
            return Err("timeScale (must be between 1 and 1000)");
        }
        if !(finite(self.player_width) && self.player_width >= 0.05 && self.player_width <= 20.0) {
            return Err("playerSize (must be between 0.05 and 20)");
        }
        // 0 lives each leaves a match nobody can win
        if !(finite(self.objective_limit) && self.objective_limit >= 1.0) {
            return Err("objectiveLimit (at least 1)");
        }
        let all = [
            ("gravityOffset", self.gravity_offset),
            ("pushRange", self.push_range),
            ("pushDelay", self.push_delay),
            ("maxStamina", self.max_stamina),
            ("pushMinAmmoToStartPush", self.push_min_ammo),
            ("pushAmmoSpendIfPushing", self.push_spend),
            ("pushAmmoSpendAtFirstPushFrame", self.push_first_spend),
            ("pushAmmoReplenish", self.ammo_regen),
            ("bbPower", self.bat_power),
            ("bbRange", self.bat_range),
            ("bbAngleVariance", self.bat_angle),
            ("bbHoldUntil", self.bat_hold_until),
            ("bbFireOn", self.bat_fire_on),
            ("bbInitAmmoCost", self.bat_init_cost),
            ("bbHoldAmmoCost", self.bat_hold_cost),
            ("bbFireFramesLength", self.bat_fire_frames),
            ("bbHideAfterFireFrames", self.bat_hide_after),
            ("bbResetOn", self.bat_reset_on),
            ("dashInitDelay", self.dash_init_delay),
            ("dashActiveLength", self.dash_active),
            ("dashCoolDownAfterLength", self.dash_cooldown),
            ("dashBoostSpeed", self.dash_boost),
            ("dashAmmoCost", self.dash_cost),
            ("rkAmmoNeeded", self.rocket_cost),
            ("rkVelocity", self.rocket_speed),
            ("rkAimRate", self.rocket_aim_rate),
            ("rkBulletRadius", self.rocket_radius),
            ("rkBulletAge", self.rocket_age),
            ("rkBulletTurnRate", self.rocket_turn_rate),
            ("rkBulletGravityScale", self.rocket_gravity_scale),
            ("rkBulletRestitution", self.rocket_restitution),
            ("rkBulletBounceCountLimit", self.rocket_bounce_limit),
            ("rkSelfBatScale", self.rocket_self_bat_scale),
            ("rkExplodeRadius", self.rocket_explode_radius),
            ("rkExplodePush", self.rocket_explode_push),
            ("egSize", self.egg_size),
            ("egAge", self.egg_age),
            ("egGravityScale", self.egg_gravity_scale),
            ("egRestitution", self.egg_restitution),
            ("egExplodeRadius", self.egg_explode_radius),
            ("egStartSpin", self.egg_spin),
            ("egMaxThrowPower", self.egg_power),
            ("egAmmoNeeded", self.egg_cost),
            ("egDelay1", self.egg_delay1),
            ("egDelay2", self.egg_delay2),
            ("egDelayBeforeAmmoUse", self.egg_delay_ammo),
            ("egAimRate", self.egg_aim_rate),
            ("egShape", self.egg_shape),
            ("playerHeight", self.player_height),
            ("ghostAfter", self.ghost_after),
            ("ghostDamping", self.ghost_damping),
            ("ghostForce", self.ghost_force),
            ("ghostRegen", self.ghost_regen),
            ("ghostRocketSpeed", self.ghost_rocket_speed),
            ("ghostRocketRadius", self.ghost_rocket_radius),
            ("ghostRocketAge", self.ghost_rocket_age),
            ("ghostRocketTurn", self.ghost_rocket_turn),
            ("ghostRocketExplode", self.ghost_rocket_explode),
        ];
        if !(0..=6).contains(&self.game_mode) {
            return Err("gameMode (must be between 0 and 6)");
        }
        for (name, v) in all {
            if !finite(v) {
                return Err(name);
            }
        }
        if self.rocket_radius <= 0.0 || self.egg_size <= 0.0 {
            return Err("projectile size (must be positive)");
        }
        if self.rocket_radius > 100.0 || self.egg_size > 100.0 || self.ghost_rocket_radius > 100.0 {
            return Err("projectile size (at most 100)");
        }
        if self.rocket_explode_radius > 100.0 || self.egg_explode_radius > 100.0 {
            return Err("explosion radius (at most 100)");
        }
        Ok(())
    }

    /// Apply a `/set <name> <value>` command: numbers are read as the original
    /// reads them (a leading number, so `5s` is 5), booleans are `true`/`on`
    /// or `false`/`off`. Returns the confirmation text, or what is wrong.
    pub fn set(&mut self, name: &str, value: &str) -> Result<String, String> {
        let n = name.to_ascii_lowercase();
        let f = parse_float(value);
        let i = parse_int(value);
        let b = match value.to_ascii_lowercase().as_str() {
            "true" | "on" => Some(true),
            "false" | "off" => Some(false),
            _ => None,
        };
        macro_rules! num {
            ($field:ident, $label:expr, $v:expr) => {{
                if $v.is_nan() {
                    return Err(format!("{} needs a number", $label));
                }
                self.$field = $v;
                Ok(format!("{}: {}", $label, js_num(self.$field)))
            }};
        }
        macro_rules! fl {
            ($field:ident, $label:expr) => {
                num!($field, $label, f)
            };
        }
        macro_rules! it {
            ($field:ident, $label:expr) => {
                num!($field, $label, i)
            };
        }
        macro_rules! bo {
            ($field:ident, $label:expr) => {{
                let Some(v) = b else { return Err(format!("{} takes true or false", $label)) };
                self.$field = v;
                Ok(format!("{}: {}", $label, v))
            }};
        }
        match n.as_str() {
            "timescale" => fl!(time_scale, "timeScale"),
            "gravityoffset" => fl!(gravity_offset, "gravityOffset"),
            "gamemode" => {
                if i.is_nan() {
                    return Err("gameMode needs a number".into());
                }
                self.game_mode = i as i32;
                Ok(format!("gameMode: {}", self.game_mode))
            }
            "pushplayers" => bo!(push_players, "pushPlayers"),
            "pushrange" => fl!(push_range, "pushRange"),
            "pushdelay" => it!(push_delay, "pushDelay"),
            "maxstamina" => fl!(max_stamina, "maxStamina"),
            "pushminammotostartpush" => fl!(push_min_ammo, "pushminammotostartpush"),
            "pushammospendifpushing" => fl!(push_spend, "pushammospendifpushing"),
            "pushammospendatfirstpushframe" => fl!(push_first_spend, "pushammospendatfirstpushframe"),
            "pushammoreplenish" => fl!(ammo_regen, "pushammoreplenish"),
            "bbpower" => fl!(bat_power, "bbPower"),
            "bbrange" => fl!(bat_range, "bbRange"),
            "bbanglevariance" => fl!(bat_angle, "bbAngleVariance"),
            "bbfireon" => fl!(bat_fire_on, "bbFireOn"),
            "bbfireframeslength" => fl!(bat_fire_frames, "bbFireFramesLength"),
            "bbhideafterfireframes" => fl!(bat_hide_after, "bbHideAfterFireFrames"),
            "bbreseton" => fl!(bat_reset_on, "bbResetOn"),
            "bbenabled" => bo!(bat_enabled, "bbEnabled"),
            "bbholduntil" => fl!(bat_hold_until, "bbHoldUntil"),
            "bbinitammocost" => fl!(bat_init_cost, "bbInitAmmoCost"),
            "bbholdammocost" => fl!(bat_hold_cost, "bbHoldAmmoCost"),
            "dashinitdelay" => it!(dash_init_delay, "dashInitDelay"),
            "dashactivelength" => it!(dash_active, "dashActiveLength"),
            "dashcooldownafterlength" => it!(dash_cooldown, "dashCoolDownAfterLength"),
            "dashboostspeed" => it!(dash_boost, "dashBoostSpeed"),
            "dashammocost" => it!(dash_cost, "dashAmmoCost"),
            "dashenabled" => bo!(dash_enabled, "dashEnabled"),
            "parachuteenabled" => bo!(parachute_enabled, "parachuteEnabled"),
            "rkammoneeded" => fl!(rocket_cost, "rkAmmoNeeded"),
            "rkvelocity" => fl!(rocket_speed, "rkVelocity"),
            "rkaimrate" => fl!(rocket_aim_rate, "rkAimRate"),
            "rkbulletround" => bo!(rocket_round, "rkBulletRound"),
            "rkbulletradius" => fl!(rocket_radius, "rkBulletRadius"),
            "rkbulletage" => fl!(rocket_age, "rkBulletAge"),
            "rkbulletturnrate" => fl!(rocket_turn_rate, "rkBulletTurnRate"),
            "rkbulletgravityscale" => fl!(rocket_gravity_scale, "rkBulletGravityScale"),
            "rkbulletbounces" => bo!(rocket_bounces, "rkBulletBounces"),
            "rkbulletrestitution" => fl!(rocket_restitution, "rkBulletRestitution"),
            "rkbulletbouncecountlimit" => fl!(rocket_bounce_limit, "rkBulletBounceCountLimit"),
            "rkselfbatscale" => fl!(rocket_self_bat_scale, "rkSelfBatScale"),
            "rkexploderadius" => fl!(rocket_explode_radius, "rkExplodeRadius"),
            "rkexplodepush" => fl!(rocket_explode_push, "rkExplodePush"),
            "egenabled" => bo!(egg_enabled, "egEnabled"),
            "egsize" => fl!(egg_size, "egSize"),
            "egage" => fl!(egg_age, "egAge"),
            "eggravityscale" => fl!(egg_gravity_scale, "egGravityScale"),
            "egrestitution" => fl!(egg_restitution, "egRestitution"),
            "egexploderadius" => fl!(egg_explode_radius, "egExplodeRadius"),
            "egstartspin" => fl!(egg_spin, "egStartSpin"),
            "egmaxthrowpower" => fl!(egg_power, "egMaxThrowPower"),
            "egammoneeded" => fl!(egg_cost, "egAmmoNeeded"),
            "egdelay1" => it!(egg_delay1, "egDelay1"),
            "egdelay2" => it!(egg_delay2, "egDelay2"),
            "egdelaybeforeammouse" => it!(egg_delay_ammo, "egDelayBeforeAmmoUse"),
            "egaimrate" => fl!(egg_aim_rate, "egAimRate"),
            "egshape" => it!(egg_shape, "egShape"),
            "playersize" => {
                let confirm = num!(player_width, "playerSize", f);
                self.player_height = self.player_width;
                confirm
            }
            "objectivelimit" => it!(objective_limit, "objectiveLimit"),
            // neobox: the original never offered recordMode in /set
            "recordmode" => bo!(record_mode, "recordMode"),
            _ => Err(format!("Couldn't find param {n}")),
        }
    }

    /// `/settings`: every setting `/set` accepts, as `name: value`, in the
    /// original's order.
    pub fn listing(&self) -> Vec<String> {
        let n = |name: &str, v: f64| format!("{name}: {}", js_num(v));
        let b = |name: &str, v: bool| format!("{name}: {v}");
        vec![
            n("timeScale", self.time_scale),
            n("gravityOffset", self.gravity_offset),
            n("gameMode", self.game_mode as f64),
            b("pushPlayers", self.push_players),
            n("pushRange", self.push_range),
            n("pushDelay", self.push_delay),
            n("maxStamina", self.max_stamina),
            n("pushMinAmmoToStartPush", self.push_min_ammo),
            n("pushAmmoSpendIfPushing", self.push_spend),
            n("pushAmmoSpendAtFirstPushFrame", self.push_first_spend),
            n("pushAmmoReplenish", self.ammo_regen),
            b("bbEnabled", self.bat_enabled),
            n("bbPower", self.bat_power),
            n("bbRange", self.bat_range),
            n("bbAngleVariance", self.bat_angle),
            n("bbFireOn", self.bat_fire_on),
            n("bbFireFramesLength", self.bat_fire_frames),
            n("bbHideAfterFireFrames", self.bat_hide_after),
            n("bbResetOn", self.bat_reset_on),
            n("bbHoldUntil", self.bat_hold_until),
            n("bbInitAmmoCost", self.bat_init_cost),
            n("bbHoldAmmoCost", self.bat_hold_cost),
            n("dashInitDelay", self.dash_init_delay),
            n("dashActiveLength", self.dash_active),
            n("dashCoolDownAfterLength", self.dash_cooldown),
            n("dashBoostSpeed", self.dash_boost),
            n("dashAmmoCost", self.dash_cost),
            b("dashEnabled", self.dash_enabled),
            n("rkAmmoNeeded", self.rocket_cost),
            n("rkVelocity", self.rocket_speed),
            n("rkAimRate", self.rocket_aim_rate),
            b("rkBulletRound", self.rocket_round),
            n("rkBulletRadius", self.rocket_radius),
            n("rkBulletAge", self.rocket_age),
            n("rkBulletTurnRate", self.rocket_turn_rate),
            n("rkBulletGravityScale", self.rocket_gravity_scale),
            b("rkBulletBounces", self.rocket_bounces),
            n("rkBulletRestitution", self.rocket_restitution),
            n("rkBulletBounceCountLimit", self.rocket_bounce_limit),
            n("rkSelfBatScale", self.rocket_self_bat_scale),
            n("rkExplodeRadius", self.rocket_explode_radius),
            n("rkExplodePush", self.rocket_explode_push),
            b("egEnabled", self.egg_enabled),
            n("egSize", self.egg_size),
            n("egAge", self.egg_age),
            n("egGravityScale", self.egg_gravity_scale),
            n("egRestitution", self.egg_restitution),
            n("egExplodeRadius", self.egg_explode_radius),
            n("egStartSpin", self.egg_spin),
            n("egMaxThrowPower", self.egg_power),
            n("egAmmoNeeded", self.egg_cost),
            n("egDelay1", self.egg_delay1),
            n("egDelay2", self.egg_delay2),
            n("egDelayBeforeAmmoUse", self.egg_delay_ammo),
            n("egAimRate", self.egg_aim_rate),
            n("egShape", self.egg_shape),
            b("parachuteEnabled", self.parachute_enabled),
            n("playerSize", self.player_width),
            n("objectiveLimit", self.objective_limit),
            b("recordMode", self.record_mode),
        ]
    }
}

/// JS-style number formatting for messages.
pub fn js_num(v: f64) -> String {
    if v.is_nan() {
        "NaN".into()
    } else if v.is_infinite() {
        if v > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if v.fract() == 0.0 && v.abs() < 1e21 {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_parses_like_js() {
        let mut s = GameSettings::default();
        assert_eq!(s.set("PushRange", "12.5abc").unwrap(), "pushRange: 12.5");
        assert_eq!(s.push_range, 12.5);
        s.set("dashInitDelay", "4.9").unwrap();
        assert_eq!(s.dash_init_delay, 4.0);
        s.set("playerSize", "1").unwrap();
        assert_eq!((s.player_width, s.player_height), (1.0, 1.0));
        assert!(s.set("nope", "1").is_err());
        s.set("bbEnabled", "off").unwrap();
        assert!(!s.bat_enabled);
        assert_eq!(s.set("bbEnabled", "yes").unwrap_err(), "bbEnabled takes true or false");
        assert_eq!(s.set("pushRange", "far").unwrap_err(), "pushRange needs a number");
        assert!(!s.bat_enabled && s.push_range == 12.5, "a refused value changes nothing");
    }

    #[test]
    fn projectiles_are_at_most_a_hundred_wide() {
        // the original's sizes, and giant ones played for fun
        for radius in [0.11, 5.0, 100.0] {
            let s = GameSettings { rocket_radius: radius, egg_size: radius, ghost_rocket_radius: radius, ..GameSettings::default() };
            assert_eq!(s.validate(), Ok(()), "{radius}");
        }
        for set in [
            (|s: &mut GameSettings| s.rocket_radius = 101.0) as fn(&mut GameSettings),
            |s| s.egg_size = 1e9,
            |s| s.ghost_rocket_radius = 1e9,
        ] {
            let mut s = GameSettings::default();
            set(&mut s);
            assert_eq!(s.validate(), Err("projectile size (at most 100)"));
        }
    }
}
