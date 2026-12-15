use anchor_lang::prelude::*;
use anchor_spl::token_interface::Mint;

declare_id!("57XxNGyn31FxS5s7C2WXPGJp1jchtBQKvuFM2PpPB1Sk");

#[program]
pub mod price_hold {
    use super::*;

    pub fn init_policy(ctx: Context<InitPolicy>, limits: Limits) -> Result<()> {
        limits.validate()?;
        ctx.accounts.policy.set_inner(Policy {
            owner: ctx.accounts.owner.key(),
            limits,
            decision_count: 0,
            bump: ctx.bumps.policy,
        });
        Ok(())
    }

    pub fn update_policy(ctx: Context<UpdatePolicy>, limits: Limits) -> Result<()> {
        limits.validate()?;
        ctx.accounts.policy.limits = limits;
        Ok(())
    }

    pub fn record_decision(
        ctx: Context<RecordDecision>,
        allowed: bool,
        rule_id: u8,
        prices_hash: [u8; 32],
    ) -> Result<()> {
        require!(
            (allowed && rule_id == 0) || (!allowed && (1..=6).contains(&rule_id)),
            PriceHoldError::InvalidRule
        );
        let policy = &mut ctx.accounts.policy;
        let index = policy.decision_count;
        policy.decision_count = index
            .checked_add(1)
            .ok_or(PriceHoldError::CounterOverflow)?;
        let slot = Clock::get()?.slot;
        let mint = ctx.accounts.mint.key();
        ctx.accounts.decision.set_inner(Decision {
            policy: policy.key(),
            index,
            mint,
            allowed,
            rule_id,
            slot,
            prices_hash,
        });
        emit!(DecisionRecorded {
            policy: policy.key(),
            decision: ctx.accounts.decision.key(),
            index,
            mint,
            allowed,
            rule_id,
            slot,
            prices_hash,
        });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitPolicy<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Policy::INIT_SPACE, seeds = [b"policy", owner.key().as_ref()], bump)]
    pub policy: Account<'info, Policy>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePolicy<'info> {
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, seeds = [b"policy", policy.owner.as_ref()], bump = policy.bump)]
    pub policy: Account<'info, Policy>,
}

#[derive(Accounts)]
pub struct RecordDecision<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, seeds = [b"policy", policy.owner.as_ref()], bump = policy.bump)]
    pub policy: Account<'info, Policy>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init, payer = owner, space = 8 + Decision::INIT_SPACE,
        seeds = [b"decision", policy.key().as_ref(), &policy.decision_count.to_le_bytes()],
        bump,
    )]
    pub decision: Account<'info, Decision>,
    pub system_program: Program<'info, System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct Limits {
    pub max_staleness_sec: u32,
    pub max_divergence_bps: u16,
    pub max_notional_cents: u64,
}

impl Limits {
    fn validate(self) -> Result<()> {
        require!(
            self.max_staleness_sec > 0
                && self.max_divergence_bps <= 10_000
                && (1..=9_007_199_254_740_991).contains(&self.max_notional_cents),
            PriceHoldError::InvalidLimits
        );
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Policy {
    pub owner: Pubkey,
    pub limits: Limits,
    pub decision_count: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Decision {
    pub policy: Pubkey,
    pub index: u64,
    pub mint: Pubkey,
    pub allowed: bool,
    pub rule_id: u8,
    pub slot: u64,
    pub prices_hash: [u8; 32],
}

#[event]
pub struct DecisionRecorded {
    pub policy: Pubkey,
    pub decision: Pubkey,
    pub index: u64,
    pub mint: Pubkey,
    pub allowed: bool,
    pub rule_id: u8,
    pub slot: u64,
    pub prices_hash: [u8; 32],
}

#[error_code]
pub enum PriceHoldError {
    #[msg("Staleness must be positive, divergence at most 10000 bps, and notional between 1 and 9007199254740991 cents")]
    InvalidLimits,
    #[msg("An allow uses rule 0; a refusal uses a rule between 1 and 6")]
    InvalidRule,
    #[msg("The decision counter is full")]
    CounterOverflow,
}
