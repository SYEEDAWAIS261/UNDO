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
4. Save the 10 recovery codes that appear (see below), tick **I have saved these codes** and choose **Done**.

Other devices are signed out. From then on, UNDO asks for the current code after your password. Each code works once. One sign-in allows 5 tries within 5 minutes; after that, enter your password again. A person can try at most 10 codes, authenticator or recovery codes together, in 15 minutes.

Resetting your password by email does not turn two-factor authentication off.

If codes are refused, check that the time on your phone is set automatically.

### Recovery codes

Recovery codes let you sign in when you do not have your phone. They look like `7KQ2-M9XD-4HTA-WB6R`. Each one works once, in place of a code from the app.

- They are shown only once: when you turn two-factor authentication on, and when you create new ones. Copy them, download them as a file, or write them down, and keep them somewhere safe such as a password manager. UNDO cannot show them again.
- To use one, choose **Use a recovery code instead** on the code step of signing in. Capital or small letters, dashes and spaces do not matter.
- After you sign in with one, you are told how many are left. **Account security** also shows how many are left, and warns you when 2 or fewer remain.
- **Create new recovery codes** replaces all of them at once; the old ones stop working. It needs your password and a code from the authenticator app, not a recovery code, so someone who only has your codes cannot make new ones.

### Other actions that ask for a code

With two-factor authentication on, these also need a code from the app or one of your recovery codes:

- changing your password,
- turning two-factor authentication off (**Turn off** under **Account security**),
- deleting your account.

Turning it off and changing your password sign out your other devices. You get an email when your password is changed (with or without two-factor authentication), when two-factor authentication is turned off, when new recovery codes are created, and when a recovery code is used to sign in or to change your password.

### Lost your phone and your recovery codes?

Contact the administrator of your UNDO installation. After checking that the request really comes from you, they can reset your two-factor authentication. That removes your authenticator app and your recovery codes and signs you out everywhere, and you get an email. You can then sign in with your password and should turn two-factor authentication on again.
