import { Transform, Type } from 'class-transformer';
import {
  IsDate,
  IsEnum,
  IsIn,
  IsMongoId,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { HouseLedgerType } from '../schemas/house-ledger.schema';

export class HouseLedgerQueryDto {
  @IsOptional() @IsEnum(HouseLedgerType) type?: HouseLedgerType;
  @IsOptional() @IsString() game_code?: string;
  @IsOptional() @IsMongoId() room_id?: string;
  @IsOptional() @IsMongoId() tournament_id?: string;
  @IsOptional() @IsMongoId() administrator_id?: string;
  @IsOptional() @Type(() => Date) @IsDate() from?: Date;
  @IsOptional() @Type(() => Date) @IsDate() to?: Date;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(200) limit = 25;
}


export const HOUSE_MOVEMENT_KINDS = ['room_fee', 'tournament_fee', 'adjustment', 'audit_refund', 'other'] as const;
export type HouseMovementKind = (typeof HOUSE_MOVEMENT_KINDS)[number];

export class HouseSummaryQueryDto {
  /** Query NOWPayments for its live balance; otherwise only the ledger and the last worker audit are read. */
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() refresh_provider?: boolean;
  @IsOptional() @Type(() => Date) @IsDate() from?: Date;
  @IsOptional() @Type(() => Date) @IsDate() to?: Date;
}

export class HouseMovementsQueryDto {
  @IsOptional() @IsIn(HOUSE_MOVEMENT_KINDS as unknown as string[]) kind?: HouseMovementKind;
  @IsOptional() @Type(() => Date) @IsDate() from?: Date;
  @IsOptional() @Type(() => Date) @IsDate() to?: Date;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(200) limit = 25;
}
