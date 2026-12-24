import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { STRICT_RATE_LIMIT } from '../common/limits';
import { AuthResponseDto } from './dto/auth-response.dto';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { AuthService } from './auth.service';
import { DemoService } from './demo.service';

@ApiTags('Auth')
@Throttle(STRICT_RATE_LIMIT)
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly demoService: DemoService,
  ) {}

  @Post('demo')
  @ApiOperation({
    summary: 'Start a demo session (no account needed)',
    description:
      'Returns a token for a private account that lasts one hour. Copy `accessToken` into **Authorize** to use the other endpoints.',
  })
  @ApiCreatedResponse({ type: AuthResponseDto })
  startDemo() {
    return this.demoService.startSession();
  }

  @Post('register')
  @ApiOperation({ summary: 'Register a new user account' })
  @ApiCreatedResponse({ type: AuthResponseDto })
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate user and return JWT token' })
  @ApiOkResponse({ type: AuthResponseDto })
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }
}
