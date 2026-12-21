# Account creation

Open **Create account** and enter your name, email address and a password of at least 10 characters with upper and lower case letters and a number.

## Confirm your email address

You receive a link that works for 48 hours. Until you open it you can sign in, but you cannot create projects.

On a server without SMTP settings no email is sent, and the app says so. In development you can read the message in the [development outbox](/dev/outbox).

## Organizations

Every account gets its own organization. It owns your projects and holds the plan. You can invite administrators on the **Team** page. They can manage every project of the organization.

## Sessions

You stay signed in for 30 days on each device. **Account security** lists the devices and can end any of them. Changing your password signs out all other devices. Resetting it signs out all of them.

## Two-factor authentication

With two-factor authentication, signing in also needs a 6-digit code from an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or 1Password. Someone who learns your password still cannot sign in.

To turn it on, open **Account security** and choose **Turn on two-factor authentication**:

1. Enter your password.
2. Scan the QR code with the app. If you cannot scan it, type the key shown below it.
3. Enter the code the app shows.

Other devices are signed out. From then on, UNDO asks for the current code after your password. Each code works once. One sign-in allows 5 tries within 5 minutes; after that, enter your password again. A person can try at most 10 codes in 15 minutes.

Resetting your password by email does not turn two-factor authentication off.

If codes are refused, check that the time on your phone is set automatically. If you lose access to your authenticator app, contact the administrator of your UNDO installation.
